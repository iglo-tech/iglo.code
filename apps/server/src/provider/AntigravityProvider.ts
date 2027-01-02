import { ANTIGRAVITY_BUILTIN_SKILL_SCOPE } from "./Drivers/AntigravitySkills.ts";
import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type {
  ServerProvider,
  ServerProviderModel,
  ServerProviderSlashCommand,
} from "@t3tools/contracts/server";
import type { AntigravitySettings } from "@t3tools/contracts/settings";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FiberHandle from "effect/FiberHandle";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  acpProviderOptionDescriptors,
  parseSessionModeState,
} from "@t3tools/provider-acp/server/sessionConfig";
import {
  DeferringFailedCheck,
  makeManagedServerProvider,
} from "@t3tools/provider-core/server/managedProvider";
import type { ProviderWorkspaceSnapshot } from "@t3tools/provider-core/server/driver";
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  buildServerProvider,
  isCommandMissingCause,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import {
  resolveUsageLimitsAfterProbe,
  withUsageAccess,
} from "@t3tools/provider-core/server/usageLimits";

import { antigravityThinkingConfig } from "./acp/AntigravityConfig.ts";

const EMPTY_MODEL_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });
const MAX_WORKSPACE_SNAPSHOTS = 32;
const HEALTH_CHECK_TIMEOUT_MS = 90_000;
const SIGN_IN_MESSAGE = "Sign in with Google to use Antigravity.";
const AUTH_UNCHECKED_MESSAGE =
  "Antigravity is installed. Google account access is not checked yet.";
// Each read launches agy, which unpacks about 1 GB, so minute-long health checks read less often.
const USAGE_REFRESH_INTERVAL_MS = 5 * 60_000;
// Set while a finished quota read republishes, so that health check does not read again.
const PublishingUsage = Context.Reference<boolean>("t3/provider/AntigravityPublishingUsage", {
  defaultValue: () => false,
});

type SessionSetupResult = Pick<
  AcpSessionRuntime.AcpSessionRuntimeStartResult["sessionSetupResult"],
  "configOptions" | "models"
>;

type RawThinkingConfig = NonNullable<ReturnType<typeof antigravityThinkingConfig>>;
/** Live and resumed observations omit `currentValue` until an authoritative default is known. */
type ThinkingConfig = Omit<RawThinkingConfig, "currentValue"> & {
  readonly currentValue?: string | undefined;
};

/** Thinking options each model reported when selected; `null` means it has none. */
export type AntigravityThinkingLevels = ReadonlyMap<string, ThinkingConfig | null>;

function thinkingCapabilities(config: ThinkingConfig | null | undefined) {
  const descriptor = config
    ? acpProviderOptionDescriptors({ configOptions: [config], modeState: undefined })[0]
    : undefined;
  if (descriptor?.type !== "select") return EMPTY_MODEL_CAPABILITIES;
  return createModelCapabilities({ optionDescriptors: [descriptor] });
}

/** Levels the last run published, so a restart keeps the defaults the picker still shows. */
function rememberedThinkingLevels(
  models: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<readonly [string, ThinkingConfig]> {
  return models.flatMap((model) => {
    const descriptor = model.capabilities?.optionDescriptors?.find(
      (option) => option.type === "select" && option.role === "reasoning",
    );
    if (descriptor?.type !== "select") return [];
    const { id, label, description, currentValue, options } = descriptor;
    const config: ThinkingConfig = {
      id,
      name: label,
      description: description ?? null,
      category: "thought_level",
      type: "select",
      currentValue,
      options: options.map((option) => ({
        value: option.id,
        name: option.label,
        description: option.description ?? null,
      })),
    };
    return [[model.slug, config] as const];
  });
}

function selectOptionValues(config: ThinkingConfig): ReadonlyArray<string> {
  return config.options.flatMap((entry) =>
    "value" in entry ? [entry.value] : entry.options.map((option) => option.value),
  );
}

function mergeLiveThinkingConfig(
  existing: ThinkingConfig | null | undefined,
  next: RawThinkingConfig | null,
): ThinkingConfig | null {
  if (next === null) return null;
  if (existing?.currentValue !== undefined) {
    return selectOptionValues(next).includes(existing.currentValue)
      ? { ...next, currentValue: existing.currentValue }
      : next;
  }
  // A live session's value is the thread's choice, not the model's default.
  const { currentValue: _selected, ...withoutDefault } = next;
  return withoutDefault;
}

function sessionModelSlug(setup: SessionSetupResult): string | undefined {
  const config = setup.configOptions?.find(
    (option) => option.id === "model" || option.category === "model",
  );
  return config?.type === "select" ? config.currentValue : setup.models?.currentModelId;
}

export function buildAntigravityModelsFromSession(
  setup: SessionSetupResult,
  thinkingLevels: AntigravityThinkingLevels = new Map(),
  options?: {
    readonly defaultModel?: string | undefined;
    readonly authoritative?: boolean;
    readonly supportsAudioInput?: boolean;
  },
): ReadonlyArray<ServerProviderModel> {
  const config = setup.configOptions?.find(
    (option) => option.id === "model" || option.category === "model",
  );
  const currentValue =
    config?.type === "select" ? config.currentValue : setup.models?.currentModelId;
  const entries =
    config?.type === "select"
      ? config.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options))
      : config === undefined
        ? (setup.models?.availableModels.map((model) => ({
            value: model.modelId,
            name: model.name,
          })) ?? [])
        : [];
  const authoritative = options?.authoritative ?? true;
  const defaultModel =
    options?.defaultModel !== undefined
      ? entries.some((entry) => entry.value === options.defaultModel)
        ? options.defaultModel
        : currentValue
      : authoritative
        ? currentValue
        : undefined;
  const currentThinking = antigravityThinkingConfig(setup.configOptions);
  const seen = new Set<string>();
  // The agent can list two IDs under one name; label the later ones so the picker tells them apart.
  const names = new Set<string>();
  return entries.flatMap((entry): ServerProviderModel[] => {
    if (!entry.value.trim() || seen.has(entry.value)) return [];
    seen.add(entry.value);
    const baseName = entry.name.trim() ? entry.name : entry.value;
    const name = names.has(baseName) ? `${baseName} (${entry.value})` : baseName;
    names.add(baseName);
    const observed =
      authoritative && entry.value === currentValue
        ? (currentThinking ?? null)
        : thinkingLevels.get(entry.value);
    return [
      {
        slug: entry.value,
        name,
        isCustom: false,
        ...(options?.supportsAudioInput ? { supportsAudioInput: true } : {}),
        ...(entry.value === defaultModel
          ? { isDefault: true, aliases: [ANTIGRAVITY_DEFAULT_MODEL] }
          : {}),
        // Levels differ per model. The registry keeps cached levels for a model reported without
        // any, and a cached default for one learned from a live session.
        capabilities: thinkingCapabilities(observed),
      },
    ];
  });
}

function nativeCommands(
  commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  const seen = new Set<string>();
  return commands.flatMap((command): ServerProviderSlashCommand[] => {
    if (!command.name.trim() || seen.has(command.name)) return [];
    seen.add(command.name);
    const description = command.description.trim();
    const hint = command.input?.hint.trim();
    return [
      {
        name: command.name,
        ...(description ? { description } : {}),
        ...(hint ? { input: { hint } } : {}),
      },
    ];
  });
}

/** Offer a bundled skill only when agy lists it, since agy leaves most of them inactive. */
function offeredSkills(
  skills: ServerProvider["skills"],
  slashCommands: ServerProvider["slashCommands"],
): ServerProvider["skills"] {
  return skills.filter(
    (skill) =>
      skill.scope !== ANTIGRAVITY_BUILTIN_SKILL_SCOPE ||
      slashCommands.some((command) => command.name === skill.name),
  );
}

function isMissingInstallation(
  error: EffectAcpErrors.AcpError | ProviderSetupError | AntigravityProbeIncompatibility,
): boolean {
  if (error._tag === "AcpSpawnError") {
    return (
      isCommandMissingCause(error.cause) ||
      (Predicate.isObject(error.cause) && error.cause.code === "ENOENT")
    );
  }
  return (
    error._tag === "ProviderSetupError" &&
    error.operation === "resolve" &&
    /not installed|missing|incomplete|changed on disk|does not publish/i.test(error.detail)
  );
}

interface AntigravityProviderState {
  readonly draft: ServerProviderDraft;
  readonly authRevision: number;
  readonly supportsAudioInput: boolean;
}

export class AntigravityProbeIncompatibility extends Schema.TaggedError<AntigravityProbeIncompatibility>()(
  "AntigravityProbeIncompatibility",
  { version: Schema.String, detail: Schema.String },
) {}

interface AntigravityProviderOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly stampIdentity: (snapshot: ServerProviderDraft) => Effect.Effect<ServerProvider>;
  readonly probe: Effect.Effect<
    EffectAcpSchema.InitializeResponse & { readonly invalidatedVersion?: string },
    EffectAcpErrors.AcpError | ProviderSetupError | AntigravityProbeIncompatibility
  >;
  readonly probeUsage?: Effect.Effect<ServerProviderUsageLimits>;
  /** Whether the user lets `probeUsage` read the sign-in. Absent means not allowed. */
  readonly usageAccess?: Effect.Effect<boolean>;
  readonly resolveMaintenance?: Effect.Effect<ProviderMaintenanceCapabilities>;
  /** Republishes the snapshot when something `stampIdentity` reads besides the draft changes. */
  readonly snapshotInputChanges?: Stream.Stream<unknown>;
  readonly canInstall?: boolean;
  readonly auth?: { readonly type: string; readonly label: string };
  /** Modes the last session advertised, saved because initialize alone does not report them. */
  readonly rememberedRuntimeModes?: ReadonlyArray<RuntimeMode>;
  readonly rememberRuntimeModes?: (modes: ReadonlyArray<RuntimeMode>) => Effect.Effect<void>;
  /** Last saved values, because passive health checks do not open an ACP session to observe slash commands, thinking levels, or unversioned overrides. */
  readonly rememberedMetadata?: Pick<ServerProvider, "version" | "slashCommands" | "models">;
}

const RUNTIME_MODES_WITHOUT_AUTO = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
] as const;

/** Auto is offered only where the session advertises agy's own Auto; elsewhere it runs Supervised. */
function antigravityRuntimeModes(
  sessionSetupResult: AcpSessionRuntime.AcpSessionRuntimeStartResult["sessionSetupResult"],
): ReadonlyArray<RuntimeMode> {
  return parseSessionModeState(sessionSetupResult)?.availableModes.some(
    (mode) => mode.id === "auto",
  )
    ? ["approval-required", "auto-accept-edits", "auto", "full-access"]
    : RUNTIME_MODES_WITHOUT_AUTO;
}

export const makeAntigravityProvider = Effect.fn("makeAntigravityProvider")(function* (
  settings: AntigravitySettings,
  options: AntigravityProviderOptions,
) {
  const usesCredentials =
    options.auth?.type === "gemini-api-key" || options.auth?.type === "agent-platform";
  const signInMessage = usesCredentials
    ? `Connect with ${options.auth.label} to use Antigravity and load models.`
    : SIGN_IN_MESSAGE;
  const authUncheckedMessage = usesCredentials
    ? `Antigravity is installed. Connect with ${options.auth.label} to load models.`
    : AUTH_UNCHECKED_MESSAGE;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const initialDraft = {
    ...buildServerProvider({
      presentation: {
        displayName: "Antigravity",
        showInteractionModeToggle: false,
        supportedRuntimeModes: options.rememberedRuntimeModes ?? RUNTIME_MODES_WITHOUT_AUTO,
      },
      enabled: settings.enabled,
      checkedAt,
      models: [],
      slashCommands: options.rememberedMetadata?.slashCommands ?? [],
      probe: {
        installed: false,
        version: options.rememberedMetadata?.version ?? null,
        status: "warning",
        auth: { status: "unknown", ...(options.auth ? { type: options.auth.type } : {}) },
        message: settings.enabled
          ? "Checking Antigravity availability."
          : "Antigravity is disabled in iglo.code settings.",
      },
    }),
    setup: { canAuthenticate: true, canInstall: options.canInstall ?? true },
    supportsConversationRollback: true,
    supportsTextGeneration: false,
    workspaceSnapshots: [],
  } satisfies ServerProviderDraft;
  const metadata = yield* SubscriptionRef.make<AntigravityProviderState>({
    draft: initialDraft,
    authRevision: 0,
    supportsAudioInput: false,
  });
  // Null marks an invalidated catalog: keep its native commands for the next lookup, but do not
  // republish it as completed discovery after a Settings refresh.
  const discoveredSkills = new Map<string, ServerProvider["skills"] | null>();
  // A probe's skills before builtin filtering, so a commit keeps builtins agy may list later.
  const probedSkills = new Map<string, ServerProvider["skills"]>();
  // Workspaces whose own session reported commands; a cwd-less (catalog) inventory leaves them.
  const workspaceNativeCommands = new Set<string>();
  const stampSnapshot = (draft: ServerProviderDraft) =>
    options.stampIdentity({
      ...draft,
      workspaceSnapshots: (draft.workspaceSnapshots ?? []).filter(
        (entry) => discoveredSkills.get(entry.cwd) !== null,
      ),
    });
  const thinkingLevels = new Map<string, ThinkingConfig | null>(
    rememberedThinkingLevels(options.rememberedMetadata?.models ?? []),
  );
  let defaultModelSlug: string | undefined;
  const observeThinkingLevels = (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
    authoritative: boolean,
  ) => {
    const model = configOptions?.find(
      (option) => option.id === "model" || option.category === "model",
    );
    if (model?.type !== "select" || !model.currentValue) return;
    const next = antigravityThinkingConfig(configOptions) ?? null;
    if (authoritative) {
      thinkingLevels.set(model.currentValue, next);
      return;
    }
    thinkingLevels.set(
      model.currentValue,
      mergeLiveThinkingConfig(thinkingLevels.get(model.currentValue), next),
    );
  };
  const rememberRuntimeModes = Effect.fn("AntigravityProvider.rememberRuntimeModes")(function* (
    previous: ReadonlyArray<RuntimeMode> | undefined,
    next: ReadonlyArray<RuntimeMode>,
  ) {
    if (options.rememberRuntimeModes && previous?.join() !== next.join()) {
      yield* options.rememberRuntimeModes(next);
    }
  });
  const getSnapshot = SubscriptionRef.get(metadata).pipe(
    Effect.flatMap((state) => stampSnapshot(state.draft)),
  );

  // The quota read can take 30 seconds, so it never blocks readiness or a session start.
  // One read at a time; sign-in, sign-out and revoked access interrupt it, so no stale read lands.
  const usageRead = yield* FiberHandle.make();
  const republish = yield* Deferred.make<Effect.Effect<ServerProvider>>();
  const managedProvider = yield* Deferred.make<ManagedServerProvider>();
  const scope = yield* Effect.scope;
  // API-key and Agent Platform sign-ins have no quota: the probe reports them unsupported
  // without reading a sign-in, so they never ask for access.
  const usageAccess = usesCredentials
    ? Effect.succeed(true)
    : (options.usageAccess ?? Effect.succeed(false));
  let lastUsageReadAt: number | undefined;
  const refreshUsage = Effect.fn("AntigravityProvider.refreshUsage")(function* (throttled = false) {
    if (!options.probeUsage || (yield* PublishingUsage)) return;
    if (!(yield* usageAccess)) return yield* denyUsage;
    // Auth stays unknown after a restart until a session starts; the read itself reports a missing
    // sign-in, so only an explicit sign-out skips it.
    const state = yield* SubscriptionRef.get(metadata);
    if (state.draft.auth.status === "unauthenticated") return;
    const now = yield* Clock.currentTimeMillis;
    if (
      throttled &&
      lastUsageReadAt !== undefined &&
      now - lastUsageReadAt < USAGE_REFRESH_INTERVAL_MS
    ) {
      return;
    }
    lastUsageReadAt = now;
    yield* FiberHandle.run(
      usageRead,
      withUsageAccess(usageAccess, options.probeUsage).pipe(
        Effect.flatMap((probed) =>
          SubscriptionRef.update(metadata, (state) => ({
            ...state,
            draft: {
              ...state.draft,
              usageLimits: resolveUsageLimitsAfterProbe({
                published: state.draft.usageLimits,
                probed,
              }),
            },
          })),
        ),
        Effect.andThen(publishUsage),
        // A health check publishes the limits of a new account together with its address.
        Effect.andThen(
          Deferred.await(republish).pipe(
            Effect.flatten,
            Effect.provideService(PublishingUsage, true),
            Effect.ignoreCause({ log: true }),
            Effect.forkIn(scope),
          ),
        ),
      ),
      // Store the fiber before it runs, so a sign-out during the read can interrupt it.
      { onlyIfMissing: true, startImmediately: false },
    );
  });
  // The health check after a read can hang for 90 seconds, so publish the same account's limits now.
  // A failed read only marks the old windows stale, which the health check publishes.
  const publishUsage = Effect.gen(function* () {
    const { auth, usageLimits } = (yield* SubscriptionRef.get(metadata)).draft;
    const managed = yield* Deferred.await(managedProvider);
    const published = yield* managed.getSnapshot;
    if (
      usageLimits?.windows.length &&
      usageLimits.stale === undefined &&
      auth.email === published.auth.email
    ) {
      const { checkedAt, windows, credentialFingerprint } = usageLimits;
      yield* managed.applyUsageLimits({
        checkedAt,
        windows,
        complete: true,
        credentialFingerprint,
        keepAuthLabel: true,
      });
    }
  });
  const resetUsage = Effect.gen(function* () {
    lastUsageReadAt = undefined;
    yield* FiberHandle.clear(usageRead);
  });
  // Publishes directly: the health check that publishes a read can hang for 90 seconds or fail.
  // Also resets the throttle, so a new grant reads at once.
  const denyUsage = Effect.gen(function* () {
    yield* resetUsage;
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const denied = { checkedAt, windows: [], needsUsageAccess: true } as const;
    const changed = yield* SubscriptionRef.modify(metadata, (state) =>
      state.draft.usageLimits?.needsUsageAccess
        ? ([false, state] as const)
        : ([true, { ...state, draft: { ...state.draft, usageLimits: denied } }] as const),
    );
    if (changed) yield* (yield* Deferred.await(managedProvider)).applyUsageLimits(denied);
  });

  const checkProvider = Effect.fn("checkAntigravityProvider")(function* () {
    if (!settings.enabled) return yield* getSnapshot;
    const before = yield* SubscriptionRef.get(metadata);
    const timeoutMs = resolveProviderProbeTimeoutMs(
      "antigravity",
      HEALTH_CHECK_TIMEOUT_MS,
      options.environment,
    );
    const result = yield* options.probe.pipe(Effect.timeoutOption(timeoutMs), Effect.result);
    const initialized =
      Result.isSuccess(result) && Option.isSome(result.success) ? result.success.value : undefined;
    const failure = Result.isFailure(result) ? result.failure : undefined;
    const incompatible = failure?._tag === "AntigravityProbeIncompatibility" ? failure : undefined;
    const version = incompatible?.version ?? initialized?.agentInfo?.version;
    const missingInstallation = failure !== undefined && isMissingInstallation(failure);
    const detail = failure?._tag === "ProviderSetupError" ? failure.detail : incompatible?.detail;
    const errorMessage =
      initialized !== undefined
        ? undefined
        : detail !== undefined
          ? detail.trim() || "Antigravity could not complete its local health check."
          : missingInstallation
            ? "Antigravity ACP runtime is not installed or its executable could not be found."
            : failure
              ? "Antigravity could not complete its local health check."
              : `Antigravity did not respond to its local health check within ${timeoutMs / 1_000} seconds.`;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const applyCheck = (state: AntigravityProviderState) => {
      if (state.authRevision !== before.authRevision) return state;
      const { message: _previousMessage, ...draft } = state.draft;
      const previousVersion =
        initialized?.invalidatedVersion === draft.version ? null : draft.version;
      const authenticated = draft.auth.status === "authenticated";
      const message =
        errorMessage ??
        (authenticated
          ? undefined
          : draft.auth.status === "unauthenticated"
            ? signInMessage
            : authUncheckedMessage);
      return {
        ...state,
        draft: {
          ...draft,
          installed: !missingInstallation,
          // Lightweight custom-launcher probes lack versions; preserve the real handshake's version.
          version: version === "unknown" ? previousVersion : version || previousVersion,
          status: errorMessage ? "error" : authenticated ? "ready" : "warning",
          checkedAt: updatedAt,
          usageLimits: missingInstallation ? undefined : draft.usageLimits,
          ...(missingInstallation
            ? {
                models: [],
                slashCommands: [],
                skills: [],
                workspaceSnapshots: [],
                supportsTextGeneration: false,
              }
            : {}),
          ...(initialized !== undefined
            ? {
                supportsTextGeneration: draft.auth.status !== "unauthenticated",
              }
            : {}),
          ...(message ? { message } : {}),
        },
      } satisfies AntigravityProviderState;
    };
    // This state is published as it changes, so a failure the managed provider discards stays out.
    const deferFailure = errorMessage !== undefined && (yield* DeferringFailedCheck);
    const next = yield* SubscriptionRef.modifySome(metadata, (state) => {
      const checked = applyCheck(state);
      const stored = deferFailure && state.draft.status === "ready" ? state : checked;
      return [checked, stored === state ? Option.none() : Option.some(stored)];
    });
    if (initialized !== undefined) yield* refreshUsage(true);
    return yield* stampSnapshot(next.draft);
  });

  const resolveMaintenance =
    options.resolveMaintenance ??
    Effect.succeed(
      makeManualOnlyProviderMaintenanceCapabilities({
        provider: ProviderDriverKind.make("antigravity"),
        packageName: null,
      }),
    );
  const managed = yield* makeManagedServerProvider({
    resolveMaintenance: () => resolveMaintenance,
    getSettings: Effect.succeed(settings),
    streamSettings: Stream.empty,
    haveSettingsChanged: () => false,
    initialSnapshot: () => getSnapshot,
    checkProvider: checkProvider(),
    enrichSnapshot: ({ publishSnapshot }) =>
      Stream.merge(
        SubscriptionRef.changes(metadata),
        Stream.mapEffect(options.snapshotInputChanges ?? Stream.empty, () =>
          SubscriptionRef.get(metadata),
        ),
      ).pipe(
        Stream.runForEach((state) =>
          stampSnapshot(state.draft).pipe(Effect.flatMap(publishSnapshot)),
        ),
      ),
  });
  yield* Deferred.succeed(republish, managed.refresh);
  yield* Deferred.succeed(managedProvider, managed);

  const onSessionStarted = Effect.fn("AntigravityProvider.onSessionStarted")(function* (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd?: string,
    session?: { readonly resumed?: boolean },
  ) {
    if (!settings.enabled) return;
    const fresh = session?.resumed !== true;
    const modelSlug = sessionModelSlug(started.sessionSetupResult);
    // A new chat can start at another level than the one the catalog probe recorded for the model.
    const authoritative =
      fresh &&
      (session === undefined ||
        modelSlug === undefined ||
        thinkingLevels.get(modelSlug)?.currentValue === undefined);
    const supportsAudioInput =
      started.initializeResult.agentCapabilities?.promptCapabilities?.audio === true;
    if (fresh && modelSlug) defaultModelSlug = modelSlug;
    observeThinkingLevels(started.sessionSetupResult.configOptions, authoritative);
    const before = yield* SubscriptionRef.get(metadata);
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const supportedRuntimeModes = antigravityRuntimeModes(started.sessionSetupResult);
    const previousModes = yield* SubscriptionRef.modify(metadata, (state) => {
      if (
        state.authRevision !== before.authRevision &&
        state.draft.auth.status === "unauthenticated"
      ) {
        return [supportedRuntimeModes, state] as const;
      }
      const { message: _previousMessage, ...draft } = state.draft;
      const workspaces = draft.workspaceSnapshots ?? [];
      const workspace = cwd ? workspaces.find((entry) => entry.cwd === cwd) : undefined;
      const next = {
        authRevision: state.authRevision + 1,
        supportsAudioInput,
        draft: {
          ...draft,
          installed: true,
          status: "ready",
          version: started.initializeResult.agentInfo?.version || draft.version,
          auth: {
            status: "authenticated",
            type: options.auth?.type ?? "oauth-personal",
            label: options.auth?.label ?? "Google account",
          },
          checkedAt: updatedAt,
          models: buildAntigravityModelsFromSession(started.sessionSetupResult, thinkingLevels, {
            defaultModel: defaultModelSlug,
            authoritative,
            supportsAudioInput,
          }),
          supportedRuntimeModes,
          supportsTextGeneration: true,
          ...(cwd
            ? {
                workspaceSnapshots: [
                  ...workspaces.filter((entry) => entry.cwd !== cwd),
                  {
                    cwd,
                    checkedAt: workspace?.checkedAt ?? updatedAt,
                    slashCommands: workspace?.slashCommands ?? draft.slashCommands,
                    // Filter the unfiltered discovery so builtins agy lists later can return.
                    skills: offeredSkills(
                      discoveredSkills.get(cwd) ?? workspace?.skills ?? [],
                      workspace?.slashCommands ?? draft.slashCommands,
                    ),
                  },
                ].slice(-MAX_WORKSPACE_SNAPSHOTS),
              }
            : {}),
        },
      } satisfies AntigravityProviderState;
      return [draft.supportedRuntimeModes, next] as const;
    });
    yield* rememberRuntimeModes(previousModes, supportedRuntimeModes);
    if (!before.draft.usageLimits || before.draft.usageLimits.unavailable) yield* refreshUsage();
  });

  const onConfigOptionsUpdated = Effect.fn("AntigravityProvider.onConfigOptionsUpdated")(function* (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
    update?: { readonly fromCatalogProbe?: boolean },
  ) {
    // Only catalog probes report a model's default level; live sessions carry per-thread overrides.
    const authoritative = update?.fromCatalogProbe === true;
    observeThinkingLevels(configOptions, authoritative);
    yield* SubscriptionRef.updateSome(metadata, (state) => {
      if (state.draft.auth.status !== "authenticated") return Option.none();
      const models = buildAntigravityModelsFromSession({ configOptions }, thinkingLevels, {
        defaultModel: defaultModelSlug,
        authoritative,
        supportsAudioInput: state.supportsAudioInput,
      });
      if (Equal.equals(state.draft.models, models)) return Option.none();
      return Option.some({ ...state, draft: { ...state.draft, models } });
    });
  });

  const onAvailableCommands = Effect.fn("AntigravityProvider.onAvailableCommands")(function* (
    commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
    cwd?: string,
  ) {
    if (!settings.enabled) return;
    const slashCommands = nativeCommands(commands);
    if (cwd) workspaceNativeCommands.add(cwd);
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    yield* SubscriptionRef.update(metadata, (state) => {
      if (state.draft.auth.status === "unauthenticated") return state;
      return {
        ...state,
        draft: {
          ...state.draft,
          slashCommands,
          ...(cwd
            ? {
                workspaceSnapshots: [
                  ...(state.draft.workspaceSnapshots ?? []).filter((entry) => entry.cwd !== cwd),
                  {
                    cwd,
                    checkedAt:
                      state.draft.workspaceSnapshots?.find((entry) => entry.cwd === cwd)
                        ?.checkedAt ?? updatedAt,
                    slashCommands,
                    skills: offeredSkills(
                      discoveredSkills.get(cwd) ??
                        state.draft.workspaceSnapshots?.find((entry) => entry.cwd === cwd)
                          ?.skills ??
                        [],
                      slashCommands,
                    ),
                  },
                ].slice(-MAX_WORKSPACE_SNAPSHOTS),
              }
            : {
                // Discovered workspaces without their own report follow the global inventory.
                workspaceSnapshots: (state.draft.workspaceSnapshots ?? []).map((entry) =>
                  workspaceNativeCommands.has(entry.cwd) ? entry : { ...entry, slashCommands },
                ),
              }),
        },
      };
    });
  });

  const clearAccountMetadata = Effect.fn("AntigravityProvider.clearAccountMetadata")(function* () {
    yield* resetUsage;
    if (!settings.enabled) return;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const previousModes = yield* SubscriptionRef.modify(metadata, (state) => [
      state.draft.supportedRuntimeModes,
      {
        authRevision: state.authRevision + 1,
        supportsAudioInput: false,
        draft: {
          ...state.draft,
          auth: {
            status: "unauthenticated",
            ...(usesCredentials ? options.auth : {}),
          },
          status: "warning",
          message: signInMessage,
          checkedAt: updatedAt,
          models: [],
          slashCommands: [],
          skills: [],
          workspaceSnapshots: [],
          supportedRuntimeModes: RUNTIME_MODES_WITHOUT_AUTO,
          supportsTextGeneration: false,
          usageLimits: undefined,
        },
      } satisfies AntigravityProviderState,
    ]);
    yield* rememberRuntimeModes(previousModes, RUNTIME_MODES_WITHOUT_AUTO);
    // Enrichment keeps published limits, so only a health check removes the old account's.
    yield* Deferred.await(republish).pipe(
      Effect.flatten,
      Effect.provideService(PublishingUsage, true),
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(scope),
    );
    discoveredSkills.clear();
    probedSkills.clear();
    thinkingLevels.clear();
    workspaceNativeCommands.clear();
    defaultModelSlug = undefined;
  });

  const commitWorkspaceSnapshot = Effect.fn("AntigravityProvider.commitWorkspaceSnapshot")(
    function* (cwd: string, snapshot: ProviderWorkspaceSnapshot) {
      const skills = probedSkills.get(cwd) ?? snapshot.skills;
      probedSkills.delete(cwd);
      yield* SubscriptionRef.update(metadata, (state) => {
        discoveredSkills.set(cwd, skills);
        const workspace = state.draft.workspaceSnapshots?.find((entry) => entry.cwd === cwd);
        return {
          ...state,
          draft: {
            ...state.draft,
            workspaceSnapshots: [
              ...(state.draft.workspaceSnapshots ?? []).filter((entry) => entry.cwd !== cwd),
              {
                cwd,
                skills: offeredSkills(
                  skills,
                  workspace?.slashCommands ?? state.draft.slashCommands,
                ),
                checkedAt: snapshot.checkedAt,
                slashCommands: workspace?.slashCommands ?? state.draft.slashCommands,
              },
            ].slice(-MAX_WORKSPACE_SNAPSHOTS),
          },
        };
      });
      return yield* snapshotForCwd(cwd).pipe(
        Effect.map((resolved) => ({ ...resolved, checkedAt: snapshot.checkedAt })),
      );
    },
  );

  const snapshotForCwd = Effect.fn("AntigravityProvider.snapshotForCwd")(function* (
    cwd: string,
    skills?: ServerProvider["skills"],
  ) {
    const snapshot = yield* SubscriptionRef.get(metadata).pipe(
      Effect.flatMap((state) => options.stampIdentity(state.draft)),
    );
    const workspace = snapshot.workspaceSnapshots?.find((entry) => entry.cwd === cwd);
    if (skills) probedSkills.set(cwd, skills);
    const resolvedSkills = offeredSkills(
      skills ?? discoveredSkills.get(cwd) ?? workspace?.skills ?? [],
      workspace?.slashCommands ?? snapshot.slashCommands,
    );
    return workspace
      ? { ...snapshot, slashCommands: workspace.slashCommands, skills: resolvedSkills }
      : { ...snapshot, skills: resolvedSkills };
  });

  const invalidateCaches = SubscriptionRef.update(metadata, (state) => {
    for (const cwd of discoveredSkills.keys()) discoveredSkills.set(cwd, null);
    const workspaces = (state.draft.workspaceSnapshots ?? []).map((entry) => {
      discoveredSkills.set(entry.cwd, null);
      return { ...entry, skills: [] };
    });
    return { ...state, draft: { ...state.draft, workspaceSnapshots: workspaces } };
  });

  return {
    snapshot: {
      ...managed,
      // The registry applies snapshots by arrival. A reading returned before the stream publishes
      // it would be replaced by the older one on the next session update.
      getSnapshot: Effect.zipWith(getSnapshot, managed.getSnapshot, (current, published) =>
        current.usageLimits?.windows.length &&
        current.usageLimits.stale === undefined &&
        published.usageLimits?.windows.length &&
        current.auth.email === published.auth.email
          ? { ...current, usageLimits: published.usageLimits }
          : current,
      ),
      // A revoked grant clears limits without a health check, which can hang. Each read launches
      // agy, so only a user's refresh skips the interval, and it joins a read already running.
      refreshUsage: ({ fresh = false } = {}) =>
        usageAccess.pipe(
          Effect.flatMap((allowed) => {
            if (!allowed && options.probeUsage && settings.enabled) return denyUsage;
            if (fresh) lastUsageReadAt = undefined;
            return managed.refreshUsage?.() ?? Effect.void;
          }),
        ),
    } satisfies ManagedServerProvider,
    onSessionStarted,
    onConfigOptionsUpdated,
    onAvailableCommands,
    // The new sign-in may be another account. Clear and republish its limits so a failed read
    // cannot fall back to them; the session start then reads the new account's limits.
    onSignedIn: resetUsage.pipe(
      Effect.andThen(
        SubscriptionRef.update(metadata, (state) => {
          const { usageLimits: _previousAccount, ...draft } = state.draft;
          return { ...state, draft };
        }),
      ),
      Effect.andThen(
        Deferred.await(republish).pipe(
          Effect.flatten,
          Effect.provideService(PublishingUsage, true),
        ),
      ),
      Effect.asVoid,
    ),
    onSignedOut: clearAccountMetadata(),
    onAuthRequired: clearAccountMetadata(),
    snapshotForCwd,
    commitWorkspaceSnapshot,
    invalidateCaches,
  };
});
