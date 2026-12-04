import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderDriverKind,
  type ProviderFleetSyncRecord,
  type ProviderInstallState,
  type ProviderInstanceConfig,
  ProviderInstanceId,
  ProviderSetupError,
  type ServerProvider,
  type ServerSettings,
  ServerSettingsError,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as ProviderFleetSync from "./ProviderFleetSync.ts";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const antigravity = ProviderDriverKind.make("antigravity");
const codex = ProviderDriverKind.make("codex");
const here = EnvironmentId.make("environment:here");
const peer = EnvironmentId.make("environment:peer");
const NOW = Date.parse("2026-11-28T12:00:00.000Z");

const record = (
  driver: ProviderDriverKind,
  present: boolean,
  changedAt: string,
  origin = "environment:peer",
): ProviderFleetSyncRecord => ({ driver, present, changedAt, origin });

it("keeps each managed driver's newest record and ignores the rest", () => {
  const older = record(antigravity, true, "2026-11-28T10:00:00.000Z", "environment:a");
  const newer = record(antigravity, false, "2026-11-28T11:00:00.000Z", "environment:b");
  const tieLow = record(codex, true, "2026-11-28T10:00:00.000Z", "environment:a");
  const tieHigh = record(codex, false, "2026-11-28T10:00:00.000Z", "environment:b");
  const none = new Set<string>();
  expect(ProviderFleetSync.mergeRecords([older, tieHigh], [[newer, tieLow]], none, NOW)).toEqual([
    newer,
    tieHigh,
  ]);
  // Equal times break by origin, the same way on every machine.
  expect(ProviderFleetSync.mergeRecords([tieLow], [[tieHigh]], none, NOW)).toEqual([tieHigh]);
  // A record dated more than a day ahead of this clock is ignored.
  const future = record(antigravity, false, "2026-12-30T00:00:00.000Z", "environment:c");
  expect(ProviderFleetSync.mergeRecords([older], [[future]], none, NOW)).toEqual([older]);
  // A driver this build does not manage never enters, so nothing can enable an instance by name.
  const unknown = record(ProviderDriverKind.make("madeUpDriver"), true, "2026-11-28T11:00:00Z");
  expect(ProviderFleetSync.mergeRecords([], [[unknown]], none, NOW)).toEqual([]);
  // A driver kept local here never follows a peer.
  expect(ProviderFleetSync.mergeRecords([older], [[newer]], new Set([antigravity]), NOW)).toEqual([
    older,
  ]);
});

it("retries a failure that may pass with growing gaps, and never a refusal", () => {
  const wanted = record(antigravity, true, "2026-11-28T10:00:00.000Z");
  const outcome = (result: "installed" | "failed" | "skipped", attempts = 1, retryAt?: string) => ({
    driver: antigravity,
    changedAt: wanted.changedAt,
    result,
    attempts,
    ...(retryAt === undefined ? {} : { retryAt }),
  });
  const pending = (outcomes: Parameters<typeof ProviderFleetSync.pendingRecords>[1]) =>
    ProviderFleetSync.pendingRecords([wanted], outcomes, new Set(), NOW);
  expect(pending([])).toEqual([wanted]);
  expect(pending([outcome("installed")])).toEqual([]);
  // No build for this platform: reported once, not retried for the same record.
  expect(pending([outcome("skipped")])).toEqual([]);
  expect(pending([outcome("failed", 1, "2026-11-28T11:59:00.000Z")])).toEqual([wanted]);
  expect(pending([outcome("failed", 1, "2026-11-28T13:00:00.000Z")])).toEqual([]);
  expect(pending([outcome("failed", ProviderFleetSync.MAX_ATTEMPTS)])).toEqual([]);
  expect(ProviderFleetSync.pendingRecords([wanted], [], new Set([antigravity]), NOW)).toEqual([]);
});

const provider = (overrides: Partial<ServerProvider>): ServerProvider => ({
  instanceId: ProviderInstanceId.make("antigravity"),
  driver: antigravity,
  enabled: true,
  installed: false,
  version: null,
  status: "warning",
  auth: { status: "unknown" },
  checkedAt: "2026-11-28T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  setup: { canAuthenticate: true, canInstall: true },
  ...overrides,
});

const install = (overrides: Partial<ProviderInstallState>): ProviderInstallState => ({
  driver: antigravity,
  operationId: null,
  phase: "idle",
  downloadedBytes: 0,
  totalBytes: null,
  version: "2.0.0",
  installedVersion: null,
  canRemove: false,
  message: null,
  ...overrides,
});

interface Peer {
  readonly environmentId: EnvironmentId;
  /** Whether it holds a live full-access link session here. */
  readonly session: boolean;
  /** Whether it advertises provider sync (newer servers). */
  readonly capable: boolean;
  readonly reply?: unknown;
}

interface Harness {
  readonly settings?: Partial<ServerSettings>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly installState?: ProviderInstallState;
  readonly startFails?: string;
  readonly installEnds?: ProviderInstallState["phase"];
  /** Signalled when an install starts, which then never ends (or ends once `gate` opens). */
  readonly hang?: Deferred.Deferred<void>;
  readonly gate?: Deferred.Deferred<void>;
  /** Settings read on every call, layered over `settings`. */
  readonly live?: () => Partial<ServerSettings>;
  /** Makes reading settings fail while it returns true. */
  readonly settingsFail?: () => boolean;
  readonly peers: ReadonlyArray<Peer>;
}

const harness = (input: Harness) =>
  Effect.gen(function* () {
    const log: Array<string> = [];
    const localChanges = yield* Queue.unbounded<{
      readonly change: ProviderInstallation.LocalRuntimeChange;
      readonly done: Deferred.Deferred<void>;
    }>();
    let settings: ServerSettings = { ...DEFAULT_SERVER_SETTINGS, ...input.settings };
    let started = false;
    const settingsChanges = yield* Queue.unbounded<Deferred.Deferred<void>>();
    const running = install({ operationId: "op-1", phase: "downloading" });
    const ends = install({
      operationId: "op-1",
      phase: input.installEnds ?? "succeeded",
      installedVersion: "2.0.0",
    });
    const layer = ProviderFleetSync.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ServerSettingsService.ServerSettingsService)({
            getSettings: Effect.suspend(() =>
              input.settingsFail?.() === true
                ? Effect.fail(
                    new ServerSettingsError({
                      settingsPath: "/settings.json",
                      operation: "read-secret",
                    }),
                  )
                : Effect.succeed({ ...settings, ...input.live?.() }),
            ),
            // Signals each settings change once the subscriber has handled it.
            subscribeChanges: Effect.succeed(
              Stream.fromQueue(settingsChanges).pipe(
                Stream.flatMap((done) =>
                  Stream.concat(
                    Stream.make({ ...settings, ...input.live?.() }),
                    Stream.fromEffect(Deferred.succeed(done, undefined)).pipe(Stream.drain),
                  ),
                ),
              ),
            ),
            updateProviderInstance: (mutation) =>
              Effect.sync(() => {
                if (mutation.operation === "upsert") {
                  log.push(`enable:${mutation.instanceId}:${mutation.instance.enabled}`);
                  settings = {
                    ...settings,
                    providerInstances: {
                      ...settings.providerInstances,
                      [mutation.instanceId]: mutation.instance as ProviderInstanceConfig,
                    },
                  };
                }
                return settings;
              }),
          }),
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(here),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => input.providers),
            refreshInstance: () => Effect.sync(() => input.providers),
          }),
          Layer.mock(ProviderInstallation.ProviderInstallation)({
            // Signals each change once the subscriber has taken it and pulls the next one.
            subscribeLocalChanges: Effect.succeed(
              Stream.fromQueue(localChanges).pipe(
                Stream.flatMap(({ change, done }) =>
                  Stream.concat(
                    Stream.make(change),
                    Stream.fromEffect(Deferred.succeed(done, undefined)).pipe(Stream.drain),
                  ),
                ),
              ),
            ),
            // Like the real state: the current value first, then the started install's progress.
            changes: () =>
              input.hang !== undefined
                ? Stream.concat(
                    Stream.make(started ? running : (input.installState ?? install({}))),
                    input.gate === undefined || !started
                      ? Stream.never
                      : Stream.fromEffect(Deferred.await(input.gate)).pipe(Stream.as(ends)),
                  )
                : started
                  ? Stream.make(running, ends)
                  : Stream.make(input.installState ?? install({})),
            start: ({ instanceId }, options) =>
              input.startFails === undefined
                ? Effect.sync(() => {
                    log.push(`install:${instanceId}:${options?.fromSync === true}`);
                    started = true;
                    return running;
                  }).pipe(
                    Effect.tap(() =>
                      input.hang === undefined
                        ? Effect.void
                        : Deferred.succeed(input.hang, undefined),
                    ),
                  )
                : Effect.fail(
                    new ProviderSetupError({
                      instanceId,
                      operation: "start",
                      detail: input.startFails,
                    }),
                  ),
            remove: ({ instanceId }, options) =>
              Effect.sync(() => {
                log.push(`remove:${instanceId}:${options?.fromSync === true}`);
                return install({});
              }),
          }),
          Layer.mock(PeerLinks.PeerLinks)({
            enabled: Effect.succeed(true),
            names: Effect.succeed(
              input.peers.map((entry) => ({ environmentId: entry.environmentId, label: "Peer" })),
            ),
            holdsSessionHere: (environmentId) =>
              Effect.succeed(
                input.peers.find((entry) => entry.environmentId === environmentId)?.session ===
                  true,
              ),
            resolve: (environmentId) =>
              Effect.succeed({
                capabilities: {
                  providerFleetSync:
                    input.peers.find((entry) => entry.environmentId === environmentId)?.capable ===
                    true,
                },
              } as never),
          }),
          Layer.mock(PeerMcpClient.PeerMcpClient)({
            call: (call) => {
              log.push(`ask:${call.environmentId}:${call.tool}:${JSON.stringify(call.arguments)}`);
              const reply = input.peers.find(
                (entry) => entry.environmentId === call.environmentId,
              )?.reply;
              return reply === undefined
                ? Effect.fail(
                    new OrchestratorMcpFailure({ code: "invalid_request", message: "no tool" }),
                  )
                : Effect.succeed(reply as never);
            },
          }),
        ),
      ),
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-fleet-sync-" }),
      ),
      Layer.provideMerge(NodeServices.layer),
    );
    return { log, layer, localChanges, settingsChanges };
  });

const peerState = (records: ReadonlyArray<unknown>, enabled = true) => ({
  providers: [{ instanceId: "x", someFutureField: { nested: true } }],
  sync: { enabled, localOnly: [], records, outcomes: [], someFutureField: 1 },
});

const readStateFile = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  return JSON.parse(yield* fs.readFileString(path.join(stateDir, "provider-fleet-sync.json")));
});

const withSync = <A, E>(
  input: Harness,
  body: (
    sync: ProviderFleetSync.ProviderFleetSync["Service"],
    log: Array<string>,
    report: (change: ProviderInstallation.LocalRuntimeChange) => Effect.Effect<void>,
    settingsChanged: Effect.Effect<void>,
  ) => Effect.Effect<A, E, ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const { log, layer, localChanges, settingsChanges } = yield* harness(input);
    return yield* Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const report = (change: ProviderInstallation.LocalRuntimeChange) =>
        Effect.gen(function* () {
          const done = yield* Deferred.make<void>();
          yield* Queue.offer(localChanges, { change, done });
          yield* Deferred.await(done);
        });
      const settingsChanged = Effect.gen(function* () {
        const done = yield* Deferred.make<void>();
        yield* Queue.offer(settingsChanges, done);
        yield* Deferred.await(done);
      });
      return yield* body(yield* ProviderFleetSync.ProviderFleetSync, log, report, settingsChanged);
    }).pipe(Effect.provide(layer));
  });

it.effect("follows only peers that may change this machine, and installs before enabling", () =>
  withSync(
    {
      providers: [provider({ enabled: false })],
      peers: [
        {
          environmentId: peer,
          session: true,
          capable: true,
          // An unknown record and future fields in the answer do not stop the rest.
          reply: peerState([
            record(antigravity, true, "2026-11-28T10:00:00.000Z"),
            { driver: "antigravity", present: "yes" },
          ]),
        },
        // Linked from here only, or its session here was revoked: never followed.
        {
          environmentId: EnvironmentId.make("environment:one-way"),
          session: false,
          capable: true,
          reply: peerState([record(codex, true, "2026-11-28T11:00:00.000Z")]),
        },
        // An older server without provider sync is never asked.
        { environmentId: EnvironmentId.make("environment:old"), session: true, capable: false },
      ],
    },
    (sync, log) =>
      Effect.gen(function* () {
        yield* sync.syncOnce;
        expect(log).toEqual([
          "ask:environment:peer:iglo-code_provider_status:{}",
          "install:antigravity:true",
          "enable:antigravity:true",
        ]);
        expect((yield* sync.state).outcomes).toMatchObject([
          { driver: antigravity, result: "installed" },
        ]);
        // What is stored and shared names runtimes only: no credential can ride along.
        const file = yield* readStateFile;
        for (const entry of file.records) {
          expect(Object.keys(entry).toSorted()).toEqual([
            "changedAt",
            "driver",
            "origin",
            "present",
          ]);
        }
        yield* sync.syncOnce;
        expect(log.filter((entry) => entry.startsWith("install:"))).toHaveLength(1);
      }),
  ),
);

it.effect("never enables an instance this machine does not manage", () =>
  withSync(
    {
      // Codex here is the user's own CLI: not a managed instance.
      providers: [
        provider({
          instanceId: ProviderInstanceId.make("codex"),
          driver: codex,
          enabled: false,
          setup: { canAuthenticate: true, canInstall: false },
        }),
      ],
      peers: [
        {
          environmentId: peer,
          session: true,
          capable: true,
          reply: peerState([record(codex, true, "2026-11-28T10:00:00.000Z")]),
        },
      ],
    },
    (sync, log) =>
      Effect.gen(function* () {
        yield* sync.syncOnce;
        expect(
          log.some((entry) => entry.startsWith("enable:") || entry.startsWith("install:")),
        ).toBe(false);
        expect((yield* sync.state).outcomes).toMatchObject([{ driver: codex, result: "skipped" }]);
      }),
  ),
);

it.effect("removes only a managed runtime, never a local install or the sign-in", () =>
  Effect.gen(function* () {
    const removal = [
      {
        environmentId: peer,
        session: true,
        capable: true,
        reply: peerState([record(antigravity, false, "2026-11-28T13:00:00.000Z")]),
      },
    ];
    yield* withSync(
      {
        providers: [provider({ installed: true })],
        installState: install({ installedVersion: "2.0.0", source: "managed" }),
        peers: removal,
      },
      (sync, log) =>
        Effect.gen(function* () {
          // Installed here earlier, so this machine has seen the provider.
          yield* sync.recordLocalChange(antigravity, true);
          yield* sync.syncOnce;
          expect(log).toContain("remove:antigravity:true");
        }),
    );
    yield* withSync(
      {
        providers: [provider({ installed: true })],
        installState: install({ installedVersion: "2.0.0", source: "local" }),
        peers: removal,
      },
      (sync, log) =>
        Effect.gen(function* () {
          yield* sync.recordLocalChange(antigravity, true);
          yield* sync.syncOnce;
          expect((yield* sync.state).outcomes).toMatchObject([{ result: "unchanged" }]);
          expect(log.some((entry) => entry.startsWith("remove:"))).toBe(false);
        }),
    );
  }),
);

it.effect("a change made here beats a record adopted from a peer whose clock runs ahead", () =>
  withSync(
    {
      providers: [provider({ installed: true })],
      installState: install({ installedVersion: "2.0.0", source: "managed" }),
      peers: [
        {
          environmentId: peer,
          session: true,
          capable: true,
          // Five hours ahead of this machine, within the one-day guard.
          reply: peerState([record(antigravity, true, "2026-11-28T17:00:00.000Z")]),
        },
      ],
    },
    (sync, log, report) =>
      Effect.gen(function* () {
        yield* sync.syncOnce;
        // The installation service reports a removal a person made here.
        yield* report({ driver: antigravity, present: false });
        const records = (yield* sync.state).records;
        expect(records).toMatchObject([{ driver: antigravity, present: false, origin: here }]);
        expect(Date.parse(records[0]!.changedAt)).toBeGreaterThan(
          Date.parse("2026-11-28T17:00:00.000Z"),
        );
        yield* sync.syncOnce;
        expect(log.filter((entry) => entry.startsWith("install:"))).toHaveLength(0);
      }),
  ),
);

it.effect("an opted-out machine neither follows nor shares", () =>
  withSync(
    {
      settings: { providerFleetSync: false },
      providers: [provider({})],
      peers: [
        {
          environmentId: peer,
          session: true,
          capable: true,
          reply: peerState([record(antigravity, true, "2026-11-28T10:00:00.000Z")]),
        },
      ],
    },
    (sync, log) =>
      Effect.gen(function* () {
        yield* sync.recordLocalChange(codex, true);
        yield* sync.syncOnce;
        expect(log).toEqual([]);
        const state = yield* sync.state;
        expect(state.enabled).toBe(false);
        expect(state.records).toEqual([]);
      }),
  ),
);

it.effect("a refusal to install, such as no build for this platform, is reported once", () =>
  withSync(
    {
      providers: [provider({ enabled: false })],
      startFails: "Google does not publish an Antigravity runtime for freebsd-x64.",
      peers: [
        {
          environmentId: peer,
          session: true,
          capable: true,
          reply: peerState([record(antigravity, true, "2026-11-28T10:00:00.000Z")]),
        },
      ],
    },
    (sync, log) =>
      Effect.gen(function* () {
        yield* sync.syncOnce;
        yield* sync.syncOnce;
        expect((yield* sync.state).outcomes).toMatchObject([
          {
            result: "skipped",
            attempts: 1,
            detail: "Google does not publish an Antigravity runtime for freebsd-x64.",
          },
        ]);
        // Left disabled: it was never installed.
        expect(log.some((entry) => entry.startsWith("enable:"))).toBe(false);
      }),
  ),
);

it.effect("a failed download is tried again later, not at once", () =>
  withSync(
    {
      providers: [provider({})],
      installEnds: "failed",
      peers: [
        {
          environmentId: peer,
          session: true,
          capable: true,
          reply: peerState([record(antigravity, true, "2026-11-28T10:00:00.000Z")]),
        },
      ],
    },
    (sync, log) =>
      Effect.gen(function* () {
        yield* sync.syncOnce;
        yield* sync.syncOnce;
        expect(log.filter((entry) => entry.startsWith("install:"))).toHaveLength(1);
        expect((yield* sync.state).outcomes).toMatchObject([
          { result: "failed", attempts: 1, retryAt: "2026-11-28T12:10:00.000Z" },
        ]);
      }),
  ),
);

it.effect("changes from the installation service are recorded, sync's own are not shared", () =>
  withSync({ providers: [provider({})], peers: [] }, (sync, _log, report) =>
    Effect.gen(function* () {
      yield* report({ driver: codex, present: true });
      expect((yield* sync.state).records).toMatchObject([
        { driver: codex, present: true, origin: here },
      ]);
    }),
  ),
);

it.effect("a person's own change is recorded while a synced install is still running", () =>
  Effect.gen(function* () {
    const hang = yield* Deferred.make<void>();
    yield* withSync(
      {
        providers: [provider({})],
        hang,
        peers: [
          {
            environmentId: peer,
            session: true,
            capable: true,
            reply: peerState([record(antigravity, true, "2026-11-28T10:00:00.000Z")]),
          },
        ],
      },
      (sync) =>
        Effect.gen(function* () {
          const round = yield* Effect.forkChild(sync.syncOnce);
          yield* Deferred.await(hang);
          yield* sync.recordLocalChange(codex, true);
          expect((yield* sync.state).records.map((entry) => entry.driver)).toContain(codex);
          yield* Fiber.interrupt(round);
        }),
    );
  }),
);

const peerWith = (records: ReadonlyArray<ProviderFleetSyncRecord>) => [
  { environmentId: peer, session: true, capable: true, reply: peerState(records) },
];

it.effect("what changes while sync is off is never shared after it is turned back on", () => {
  let on = true;
  return withSync(
    { providers: [provider({})], peers: [], live: () => ({ providerFleetSync: on }) },
    (sync) =>
      Effect.gen(function* () {
        yield* sync.recordLocalChange(antigravity, true);
        on = false;
        yield* sync.recordLocalChange(antigravity, false);
        on = true;
        expect((yield* sync.state).records).toEqual([]);
      }),
  );
});

it.effect("a machine that never saw the provider does not act on an old removal", () =>
  withSync(
    {
      providers: [provider({ installed: true })],
      installState: install({ installedVersion: "2.0.0", source: "managed" }),
      peers: peerWith([record(antigravity, false, "2026-06-01T00:00:00.000Z")]),
    },
    (sync, log) =>
      Effect.gen(function* () {
        yield* sync.syncOnce;
        expect(log.some((entry) => entry.startsWith("remove:"))).toBe(false);
        expect((yield* sync.state).outcomes).toMatchObject([{ result: "skipped" }]);
      }),
  ),
);

it.effect("a provider disabled here stays disabled when a peer updates its runtime", () =>
  withSync(
    {
      providers: [provider({ installed: true, enabled: false })],
      installState: install({ installedVersion: "2.0.0", source: "managed" }),
      peers: peerWith([record(antigravity, true, "2026-11-28T11:00:00.000Z")]),
    },
    (sync, log) =>
      Effect.gen(function* () {
        yield* sync.syncOnce;
        expect(log.some((entry) => entry.startsWith("enable:"))).toBe(false);
        expect((yield* sync.state).outcomes).toMatchObject([{ result: "unchanged" }]);
      }),
  ),
);

it.effect("an instance with its own executable is never treated as managed", () =>
  withSync(
    {
      settings: {
        providerInstances: {
          [ProviderInstanceId.make("antigravity")]: {
            driver: antigravity,
            config: { binaryPath: "/opt/agy" },
          },
        },
      },
      providers: [provider({ enabled: false })],
      peers: peerWith([record(antigravity, true, "2026-11-28T11:00:00.000Z")]),
    },
    (sync, log) =>
      Effect.gen(function* () {
        yield* sync.syncOnce;
        expect(
          log.some((entry) => entry.startsWith("install:") || entry.startsWith("enable:")),
        ).toBe(false);
        expect((yield* sync.state).outcomes).toMatchObject([{ result: "skipped" }]);
      }),
  ),
);

it.effect("a release lookup that failed is retried, a cancelled install is not", () =>
  Effect.gen(function* () {
    yield* withSync(
      {
        providers: [provider({})],
        startFails:
          "Could not find a native Antigravity CLI release. Check the network connection and try again.",
        peers: peerWith([record(antigravity, true, "2026-11-28T11:00:00.000Z")]),
      },
      (sync) =>
        Effect.gen(function* () {
          yield* sync.syncOnce;
          expect((yield* sync.state).outcomes).toMatchObject([{ result: "failed", attempts: 1 }]);
        }),
    );
    yield* withSync(
      {
        providers: [provider({})],
        installEnds: "cancelled",
        peers: peerWith([record(antigravity, true, "2026-11-28T11:00:00.000Z")]),
      },
      (sync) =>
        Effect.gen(function* () {
          yield* sync.syncOnce;
          expect((yield* sync.state).outcomes).toMatchObject([{ result: "skipped" }]);
        }),
    );
  }),
);

it.effect("a person's change during a synced install keeps its own outcome", () =>
  Effect.gen(function* () {
    const hang = yield* Deferred.make<void>();
    const gate = yield* Deferred.make<void>();
    yield* withSync(
      {
        providers: [provider({})],
        hang,
        gate,
        peers: peerWith([record(antigravity, true, "2026-11-28T11:00:00.000Z")]),
      },
      (sync) =>
        Effect.gen(function* () {
          const round = yield* Effect.forkChild(sync.syncOnce);
          yield* Deferred.await(hang);
          yield* sync.recordLocalChange(antigravity, false);
          yield* Deferred.succeed(gate, undefined);
          yield* Fiber.join(round);
          const state = yield* sync.state;
          expect(state.records).toMatchObject([{ present: false, origin: here }]);
          expect(state.outcomes).toMatchObject([{ result: "local" }]);
        }),
    );
  }),
);

it.effect.each([
  { case: "turning sync off", leave: { providerFleetSync: false } },
  { case: "keeping the provider local", leave: { providerFleetSyncLocalOnly: [antigravity] } },
] as const)("after $case and back, a removal made meanwhile is not applied", ({ leave }) => {
  let out = false;
  let records = [record(antigravity, true, "2026-11-28T10:00:00.000Z")];
  return withSync(
    {
      providers: [provider({ installed: true })],
      installState: install({ installedVersion: "2.0.0", source: "managed" }),
      live: () => (out ? leave : {}),
      peers: [
        {
          environmentId: peer,
          session: true,
          capable: true,
          get reply() {
            return peerState(records);
          },
        },
      ],
    },
    (sync, log, _report, settingsChanged) =>
      Effect.gen(function* () {
        // Following the fleet: this machine holds the install record.
        yield* sync.syncOnce;
        expect((yield* sync.state).records).toHaveLength(1);
        out = true;
        yield* settingsChanged;
        // While it is out, another machine removes the provider.
        records = [record(antigravity, false, "2026-11-28T11:00:00.000Z")];
        out = false;
        yield* settingsChanged;
        yield* sync.syncOnce;
        expect(log.some((entry) => entry.startsWith("remove:"))).toBe(false);
        expect((yield* sync.state).outcomes).toMatchObject([{ result: "skipped" }]);
      }),
  );
});

it.effect("settings that cannot be read keep every record", () => {
  let failing = false;
  return withSync(
    {
      providers: [provider({})],
      peers: [],
      settingsFail: () => failing,
    },
    (sync, _log, _report, settingsChanged) =>
      Effect.gen(function* () {
        yield* sync.recordLocalChange(codex, false);
        failing = true;
        yield* settingsChanged;
        yield* sync.syncOnce;
        failing = false;
        expect((yield* sync.state).records).toMatchObject([{ driver: codex, present: false }]);
      }),
  );
});

it.effect("opting out while peers answer installs nothing", () => {
  let on = true;
  return withSync(
    {
      providers: [provider({ enabled: false })],
      live: () => ({ providerFleetSync: on }),
      peers: [
        {
          environmentId: peer,
          session: true,
          capable: true,
          get reply() {
            // The person turns sync off while this round waits on the peer.
            on = false;
            return peerState([record(antigravity, true, "2026-11-28T11:00:00.000Z")]);
          },
        },
      ],
    },
    (sync, log) =>
      Effect.gen(function* () {
        yield* sync.syncOnce;
        expect(
          log.some((entry) => entry.startsWith("install:") || entry.startsWith("enable:")),
        ).toBe(false);
      }),
  );
});
