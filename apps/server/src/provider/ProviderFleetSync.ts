import {
  ProviderDriverKind,
  type ProviderFleetSyncOutcome,
  ProviderFleetSyncOutcome as ProviderFleetSyncOutcomeSchema,
  type ProviderFleetSyncRecord,
  ProviderFleetSyncRecord as ProviderFleetSyncRecordSchema,
  type ProviderFleetSyncState,
  type ProviderInstallState,
  ProviderSetupError,
  type ServerProvider,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

/** The runtimes iglo.code installs itself. Install and removal touch only their tools directory. */
export const SYNCED_DRIVERS: ReadonlySet<string> = new Set(
  ["antigravity", "codex"].map((driver) => ProviderDriverKind.make(driver)),
);
/**
 * Total tries for a failure that may pass (a download, a runtime in use), the gap doubling from
 * ten minutes: about 21 hours from first try to last.
 */
export const MAX_ATTEMPTS = 8;
const FIRST_RETRY_MS = 10 * 60 * 1000;
const ROUND_INTERVAL = Duration.minutes(10);
const FIRST_ROUND_DELAY = Duration.minutes(1);
const PEER_TIMEOUT = Duration.seconds(20);
const INSTALL_TIMEOUT = Duration.minutes(30);
/** A peer record dated further ahead than this is ignored, so a wrong clock cannot win forever. */
const MAX_CLOCK_LEAD_MS = 24 * 60 * 60 * 1000;
const MAX_ORIGIN_LENGTH = 256;
const SETTLED = new Set<ProviderInstallState["phase"]>([
  "idle",
  "succeeded",
  "failed",
  "cancelled",
]);

const StateFile = Schema.Struct({
  records: Schema.Array(ProviderFleetSyncRecordSchema),
  outcomes: Schema.Array(ProviderFleetSyncOutcomeSchema),
});
type StateFile = typeof StateFile.Type;
const EMPTY: StateFile = { records: [], outcomes: [] };
const decodeStateFile = Schema.decodeUnknownOption(Schema.fromJsonString(StateFile));
const encodeStateFile = Schema.encodeSync(Schema.fromJsonString(StateFile));

/** Only what sync reads from a peer: anything else in its answer may change between versions. */
const PeerSyncView = Schema.Struct({
  sync: Schema.optional(
    Schema.Struct({ enabled: Schema.Boolean, records: Schema.Array(Schema.Unknown) }),
  ),
});
const decodeRecord = Schema.decodeUnknownOption(ProviderFleetSyncRecordSchema);
const isSetupError = Schema.is(ProviderSetupError);

const parsedAt = (record: ProviderFleetSyncRecord) => Date.parse(record.changedAt);

/** Newest wins; equal times break by origin so every environment picks the same record. */
const isNewer = (candidate: ProviderFleetSyncRecord, current?: ProviderFleetSyncRecord) => {
  const at = parsedAt(candidate);
  if (Number.isNaN(at)) return false;
  if (current === undefined) return true;
  const currentAt = parsedAt(current);
  return (
    Number.isNaN(currentAt) ||
    at > currentAt ||
    (at === currentAt && candidate.origin > current.origin)
  );
};

/**
 * The records to keep after hearing peers: each synced driver's newest. Drivers this build does
 * not manage, drivers kept local, and records dated too far ahead are ignored.
 */
export const mergeRecords = (
  local: ReadonlyArray<ProviderFleetSyncRecord>,
  peers: ReadonlyArray<ReadonlyArray<ProviderFleetSyncRecord>>,
  localOnly: ReadonlySet<string>,
  nowMs: number,
) => {
  const merged = new Map(local.map((record) => [record.driver, record]));
  for (const records of peers) {
    for (const record of records) {
      if (!SYNCED_DRIVERS.has(record.driver) || localOnly.has(record.driver)) continue;
      if (record.origin.length === 0 || record.origin.length > MAX_ORIGIN_LENGTH) continue;
      if (parsedAt(record) > nowMs + MAX_CLOCK_LEAD_MS) continue;
      if (isNewer(record, merged.get(record.driver))) merged.set(record.driver, record);
    }
  }
  return [...merged.values()];
};

/** Records this environment still has to act on at `nowMs`. */
export const pendingRecords = (
  records: ReadonlyArray<ProviderFleetSyncRecord>,
  outcomes: ReadonlyArray<ProviderFleetSyncOutcome>,
  localOnly: ReadonlySet<string>,
  nowMs: number,
) =>
  records.filter((record) => {
    if (!SYNCED_DRIVERS.has(record.driver) || localOnly.has(record.driver)) return false;
    const outcome = outcomes.find((candidate) => candidate.driver === record.driver);
    if (outcome === undefined || outcome.changedAt !== record.changedAt) return true;
    if (outcome.result !== "failed" || outcome.attempts >= MAX_ATTEMPTS) return false;
    return outcome.retryAt === undefined || Date.parse(outcome.retryAt) <= nowMs;
  });

/** The managed instance of `driver` this environment already has; sync never creates one. */
const managedInstance = (
  providers: ReadonlyArray<ServerProvider>,
  driver: ProviderDriverKind,
  customPaths: ReadonlySet<string>,
) =>
  providers
    .filter(
      (provider) =>
        provider.driver === driver &&
        provider.setup?.canInstall === true &&
        // An instance pointed at its own executable never runs the managed runtime.
        !customPaths.has(provider.instanceId),
    )
    .toSorted(
      (left, right) =>
        Number((right.instanceId as string) === driver) -
        Number((left.instanceId as string) === driver),
    )
    .at(0);

/**
 * Refusals the next try cannot change: no build for this platform, a custom executable, or an
 * instance not set up for a managed runtime. Others (a release lookup that timed out) back off
 * and retry. The texts are the installers' own (AntigravityInstallation, CodexInstallation,
 * providerInstallation).
 */
const FINAL_REFUSALS = [
  "does not publish",
  "uses a custom executable",
  "custom path inside",
  "Choose managed setup",
  "Managed installation is not available",
];
const isFinalRefusal = (detail: string) =>
  FINAL_REFUSALS.some((fragment) => detail.includes(fragment));

type ApplyResult = {
  readonly result: ProviderFleetSyncOutcome["result"];
  readonly detail?: string;
};

/** Only text the provider services wrote for people; anything else could carry a local path. */
const safeDetail = (cause: Cause.Cause<unknown>) =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => "The change failed.",
    onSome: (error) => (isSetupError(error) ? error.detail : "The change failed."),
  });

export class ProviderFleetSync extends Context.Service<
  ProviderFleetSync,
  {
    /** What this environment shares with its peers. Records are withheld while it opts out. */
    readonly state: Effect.Effect<ProviderFleetSyncState>;
    /** A person or agent here installed or removed `driver`'s runtime. */
    readonly recordLocalChange: (
      driver: ProviderDriverKind,
      present: boolean,
    ) => Effect.Effect<void>;
    /** Hears every peer that may change this environment once, and applies newer records. */
    readonly syncOnce: Effect.Effect<void>;
  }
>()("t3/provider/ProviderFleetSync") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const installation = yield* ProviderInstallation.ProviderInstallation;
  const links = yield* PeerLinks.PeerLinks;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const filePath = path.join(config.stateDir, "provider-fleet-sync.json");
  // `lock` guards the state file and is held briefly; `rounds` keeps one round at a time.
  // An apply can wait minutes on an install, and a person's own change must not wait on it.
  const lock = yield* Semaphore.make(1);
  const rounds = yield* Semaphore.make(1);

  const provide = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const read = Effect.gen(function* () {
    const raw = yield* fs.readFileString(filePath).pipe(Effect.option);
    if (Option.isNone(raw)) return EMPTY;
    const decoded = decodeStateFile(raw.value);
    if (Option.isSome(decoded)) return decoded.value;
    // Written by another version: keep it beside a fresh one rather than overwrite it.
    const stamp = DateTime.toEpochMillis(yield* DateTime.now);
    yield* fs.rename(filePath, `${filePath}.unreadable-${stamp}`).pipe(Effect.ignore);
    yield* Effect.logWarning("Provider sync state was unreadable; kept it and started fresh.");
    return EMPTY;
  });
  const write = (state: StateFile) =>
    provide(writeFileStringAtomically({ filePath, contents: encodeStateFile(state) })).pipe(
      Effect.ignore({ log: true }),
    );
  /** None when settings cannot be read: never taken as "sync is off", which would forget records. */
  const readOptions = settings.getSettings.pipe(
    Effect.map((current) => ({
      enabled: current.providerFleetSync,
      localOnly: new Set<string>(current.providerFleetSyncLocalOnly),
      localOnlyList: current.providerFleetSyncLocalOnly,
    })),
    Effect.option,
  );
  /** Whether this machine follows `driver` right now; false when settings cannot be read. */
  const follows = (driver: string) =>
    Effect.map(readOptions, (read) =>
      Option.match(read, {
        onNone: () => false,
        onSome: ({ enabled, localOnly }) => enabled && !localOnly.has(driver),
      }),
    );
  /** For display and gating a round: unreadable settings read as off, which pauses sync. */
  const options = Effect.map(readOptions, (read) =>
    Option.getOrElse(read, () => ({
      enabled: false,
      localOnly: new Set<string>(),
      localOnlyList: [] as ReadonlyArray<ProviderDriverKind>,
    })),
  );

  const withOutcome = (
    state: StateFile,
    record: ProviderFleetSyncRecord,
    outcome: ApplyResult,
    nowMs: number,
  ): StateFile => {
    const previous = state.outcomes.find((entry) => entry.driver === record.driver);
    const attempts =
      previous !== undefined && previous.changedAt === record.changedAt ? previous.attempts + 1 : 1;
    const retryAt =
      outcome.result === "failed"
        ? DateTime.formatIso(DateTime.makeUnsafe(nowMs + FIRST_RETRY_MS * 2 ** (attempts - 1)))
        : undefined;
    return {
      ...state,
      outcomes: [
        ...state.outcomes.filter((entry) => entry.driver !== record.driver),
        {
          driver: record.driver,
          changedAt: record.changedAt,
          result: outcome.result,
          attempts,
          ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
          ...(retryAt === undefined ? {} : { retryAt }),
        },
      ],
    };
  };

  const customPathInstances = settings.getSettings.pipe(
    Effect.map((current) => {
      const ids = new Set<string>();
      for (const [id, entry] of Object.entries(deriveProviderInstanceConfigMap(current))) {
        const config: unknown = entry.config;
        if (
          typeof config === "object" &&
          config !== null &&
          "binaryPath" in config &&
          typeof config.binaryPath === "string" &&
          config.binaryPath.trim().length > 0 &&
          // The installer accepts Codex's own command name as the managed runtime.
          // The installer's settings schema trims the path before the same comparison.
          !(entry.driver === "codex" && config.binaryPath.trim() === "codex")
        ) {
          ids.add(id);
        }
      }
      return ids as ReadonlySet<string>;
    }),
    Effect.orElseSucceed((): ReadonlySet<string> => new Set()),
  );

  const enableInstance = Effect.fn("ProviderFleetSync.enableInstance")(function* (
    provider: ServerProvider,
  ) {
    if (provider.enabled) return;
    const current = yield* settings.getSettings;
    const instance = deriveProviderInstanceConfigMap(current)[provider.instanceId] ?? {
      driver: provider.driver,
    };
    yield* settings.updateProviderInstance({
      operation: "upsert",
      instanceId: provider.instanceId,
      instance: { ...instance, enabled: true },
    });
    yield* registry.refreshInstance(provider.instanceId);
  });

  const awaitOperation = Effect.fn("ProviderFleetSync.awaitOperation")(function* (
    instanceId: ServerProvider["instanceId"],
    started: ProviderInstallState,
  ) {
    let settled = started;
    if (started.operationId === null || SETTLED.has(started.phase)) return settled;
    yield* installation.changes({ instanceId }).pipe(
      Stream.tap((next) =>
        Effect.sync(() => {
          settled = next;
        }),
      ),
      Stream.takeUntil(
        (next) => next.operationId !== started.operationId || SETTLED.has(next.phase),
      ),
      Stream.runDrain,
      Effect.timeoutOption(INSTALL_TIMEOUT),
    );
    if (settled.operationId === started.operationId && !SETTLED.has(settled.phase)) {
      // Leaves the round free for other records; the retry backoff applies.
      return {
        ...settled,
        phase: "failed" as const,
        message: "The install did not finish in time.",
      };
    }
    return settled.operationId === started.operationId
      ? settled
      : { ...settled, phase: "failed" as const, message: "Another install replaced this one." };
  });

  const apply = Effect.fn("ProviderFleetSync.apply")(function* (
    record: ProviderFleetSyncRecord,
  ): Effect.fn.Return<ApplyResult, ProviderSetupError> {
    const target = managedInstance(
      yield* registry.getProviders,
      record.driver,
      yield* customPathInstances,
    );
    if (target === undefined) {
      return {
        result: "skipped",
        detail: "No instance here uses an iglo.code-managed runtime for this provider.",
      };
    }
    const instanceId = target.instanceId;
    const current = Option.flatten(
      yield* installation.changes({ instanceId }).pipe(Stream.runHead, Effect.option),
    );
    const managedInstalled =
      Option.isSome(current) && ProviderInstallation.hasManagedRuntime(current.value);
    if (!record.present) {
      if (!managedInstalled) return { result: "unchanged" };
      // Removes the runtime only; sign-ins live outside it, so they stay. A runtime in use is
      // refused by the installer and tried again later.
      // Opted out or pinned local while this round ran: leave the runtime.
      if (!(yield* follows(record.driver))) return { result: "unchanged" };
      yield* installation.remove({ instanceId }, { fromSync: true });
      return { result: "removed" };
    }
    // Already there: a peer's update or re-check is not a reason to touch this machine's choice
    // to keep the provider disabled.
    if (target.installed || managedInstalled) return { result: "unchanged" };
    // A refusal that cannot change (no build for this platform) is final for this record.
    const started = yield* installation.start({ instanceId }, { fromSync: true }).pipe(
      Effect.catchTags({
        ProviderSetupError: (error) => Effect.succeed({ refused: error.detail } as const),
      }),
    );
    if ("refused" in started) {
      return {
        result: isFinalRefusal(started.refused) ? "skipped" : "failed",
        detail: started.refused,
      };
    }
    const settled = yield* awaitOperation(instanceId, started);
    if (settled.phase === "cancelled") {
      return { result: "skipped", detail: "The install was cancelled on this machine." };
    }
    if (settled.phase === "failed") {
      return { result: "failed", detail: settled.message ?? "The install failed." };
    }
    // Enabled only once the runtime works, so a failed install leaves the provider as it was.
    const after = managedInstance(
      yield* registry.refreshInstance(instanceId),
      record.driver,
      yield* customPathInstances,
    );
    if (after !== undefined && (yield* follows(record.driver))) {
      yield* enableInstance(after).pipe(Effect.ignore({ log: true }));
    }
    return { result: "installed" };
  });

  /** A peer may change this environment only while it holds a live link session here. */
  const followedPeers = Effect.gen(function* () {
    if (!(yield* links.enabled)) return [];
    const names = yield* links.names.pipe(Effect.orElseSucceed(() => []));
    const followed = yield* Effect.forEach(
      names,
      ({ environmentId }) =>
        Effect.gen(function* () {
          if (!(yield* links.holdsSessionHere(environmentId))) return Option.none();
          const resolved = yield* links.resolve(environmentId).pipe(Effect.option);
          // Older peers do not advertise provider sync, so they are never asked.
          return Option.isSome(resolved) && resolved.value.capabilities.providerFleetSync === true
            ? Option.some(environmentId)
            : Option.none();
        }),
      { concurrency: 4 },
    );
    return followed.flatMap((entry) => (Option.isSome(entry) ? [entry.value] : []));
  });

  const peerRecords = Effect.gen(function* () {
    const followed = yield* followedPeers;
    return yield* Effect.forEach(
      followed,
      (environmentId) =>
        peers
          .call({
            environmentId,
            tool: "iglo-code_provider_status",
            arguments: {},
            limits: { runtimeMode: "approval-required", interactionMode: "plan" },
            success: PeerSyncView,
          })
          .pipe(
            Effect.timeoutOption(PEER_TIMEOUT),
            Effect.map((answer) => {
              const sync = Option.isSome(answer) ? answer.value.sync : undefined;
              if (sync === undefined || !sync.enabled) return [];
              return sync.records.flatMap((entry) => {
                const record = decodeRecord(entry);
                return Option.isSome(record) ? [record.value] : [];
              });
            }),
            Effect.orElseSucceed(() => []),
          ),
      { concurrency: 4 },
    );
  });

  const now = Effect.map(DateTime.now, DateTime.toEpochMillis);

  /**
   * Forgets the records of drivers this machine no longer follows (sync off, or kept local).
   * Rejoining then starts like first contact: it installs what the fleet has, but never acts on
   * a removal made while it was out.
   */
  const forgetUnfollowed = lock.withPermit(
    Effect.gen(function* () {
      const read_ = yield* readOptions;
      if (Option.isNone(read_)) {
        yield* Effect.logWarning("Provider sync could not read settings; kept its records.");
        return;
      }
      const { enabled, localOnly } = read_.value;
      const followed = (driver: string) => enabled && !localOnly.has(driver);
      const state = yield* read;
      if (state.records.every((entry) => followed(entry.driver))) return;
      yield* write({
        records: state.records.filter((entry) => followed(entry.driver)),
        outcomes: state.outcomes.filter((entry) => followed(entry.driver)),
      });
    }),
  );

  const syncOnce = rounds.withPermit(
    Effect.gen(function* () {
      yield* forgetUnfollowed;
      const { enabled } = yield* options;
      if (!enabled) return;
      const heard = yield* peerRecords;
      const pending = yield* lock.withPermit(
        Effect.gen(function* () {
          // Settings may have changed while peers answered; merge with what holds now.
          const fresh = yield* readOptions;
          if (Option.isNone(fresh) || !fresh.value.enabled) return [];
          const localOnly = fresh.value.localOnly;
          const state = yield* read;
          const nowMs = yield* now;
          const records = mergeRecords(state.records, heard, localOnly, nowMs);
          // A machine joining the fleet (or rejoining after opting out) does not act on a removal
          // it never saw happen: it adopts the record so it stops re-sharing, and keeps its runtime.
          let outcomes = state.outcomes;
          for (const record of records) {
            const known = state.records.some((entry) => entry.driver === record.driver);
            if (known || record.present) continue;
            outcomes = withOutcome(
              { records, outcomes },
              record,
              { result: "skipped", detail: "Removed elsewhere before this machine followed it." },
              nowMs,
            ).outcomes;
          }
          const next = { records, outcomes };
          if (encodeStateFile(next) !== encodeStateFile(state)) yield* write(next);
          return pendingRecords(records, outcomes, localOnly, nowMs);
        }),
      );
      for (const candidate of pending) {
        // A person's change during this round replaces the record; the old one is not applied.
        const current = yield* lock.withPermit(
          Effect.map(read, (state) =>
            state.records.find(
              (entry) =>
                entry.driver === candidate.driver &&
                entry.changedAt === candidate.changedAt &&
                entry.origin === candidate.origin,
            ),
          ),
        );
        if (current === undefined || !(yield* follows(current.driver))) continue;
        const outcome = yield* apply(current).pipe(
          Effect.catchCause((cause) => {
            const detail = safeDetail(cause);
            return Effect.succeed<ApplyResult>({
              result: isFinalRefusal(detail) ? "skipped" : "failed",
              detail,
            });
          }),
        );
        yield* lock.withPermit(
          Effect.gen(function* () {
            const state = yield* read;
            const latest = state.records.find((entry) => entry.driver === current.driver);
            if (latest?.changedAt !== current.changedAt || latest.origin !== current.origin) return;
            yield* write(withOutcome(state, current, outcome, yield* now));
          }),
        );
      }
    }),
  );

  const recordLocalChange = (driver: ProviderDriverKind, present: boolean) =>
    lock.withPermit(
      Effect.gen(function* () {
        if (!SYNCED_DRIVERS.has(driver)) return;
        const state = yield* read;
        const current = yield* readOptions;
        // Unreadable settings keep the change rather than forget anything; forgetting on an
        // unread setting is what once wiped every record.
        if (
          Option.isSome(current) &&
          (!current.value.enabled || current.value.localOnly.has(driver))
        ) {
          // Kept to this machine: forget the driver's record so turning sync back on later
          // shares nothing changed while it was off.
          if (state.records.some((entry) => entry.driver === driver)) {
            yield* write({
              records: state.records.filter((entry) => entry.driver !== driver),
              outcomes: state.outcomes.filter((entry) => entry.driver !== driver),
            });
          }
          return;
        }
        const previous = state.records.find((entry) => entry.driver === driver);
        const nowMs = yield* now;
        // Later than any record already held, even one adopted from a peer whose clock runs ahead.
        const at = Math.max(nowMs, previous === undefined ? 0 : parsedAt(previous) + 1);
        const record: ProviderFleetSyncRecord = {
          driver,
          present,
          changedAt: DateTime.formatIso(DateTime.makeUnsafe(at)),
          origin: yield* environment.getEnvironmentId,
        };
        yield* write(
          withOutcome(
            {
              ...state,
              records: [...state.records.filter((entry) => entry.driver !== driver), record],
            },
            record,
            { result: "local" },
            nowMs,
          ),
        );
      }),
    );

  // The installation service reports what people and agents change here, from any surface.
  // Turning sync off or keeping a driver local forgets its records at once, not at the next round.
  const settingsChanges = yield* settings.subscribeChanges;
  yield* forgetUnfollowed;
  yield* settingsChanges.pipe(
    Stream.runForEach(() =>
      forgetUnfollowed.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Provider sync could not apply a settings change.", { cause }),
        ),
      ),
    ),
    Effect.forkScoped,
  );

  const localChanges = yield* installation.subscribeLocalChanges;
  yield* localChanges.pipe(
    Stream.runForEach((change) =>
      recordLocalChange(change.driver, change.present).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Provider sync could not record a local change.", { cause }),
        ),
      ),
    ),
    Effect.forkScoped,
  );

  const state = Effect.gen(function* () {
    const { enabled, localOnly, localOnlyList } = yield* options;
    const file = yield* lock.withPermit(read);
    return {
      enabled,
      localOnly: localOnlyList,
      // An opted-out environment shares nothing, so peers cannot follow it by mistake.
      records: enabled ? file.records.filter((record) => !localOnly.has(record.driver)) : [],
      outcomes: file.outcomes,
    };
  });

  return ProviderFleetSync.of({ state, recordLocalChange, syncOnce });
});

export const layer = Layer.effect(ProviderFleetSync, make);

/** Runs a round a minute after start, then every ten minutes, as long as the server runs. */
export const layerLoop = Layer.effectDiscard(
  Effect.gen(function* () {
    const sync = yield* ProviderFleetSync;
    yield* forkParked(
      Effect.sleep(FIRST_ROUND_DELAY).pipe(
        Effect.andThen(
          Effect.forever(
            sync.syncOnce.pipe(
              Effect.catchCause((cause) => Effect.logWarning("Provider sync failed.", { cause })),
              Effect.andThen(Effect.sleep(ROUND_INTERVAL)),
            ),
          ),
        ),
      ),
    );
  }),
);
