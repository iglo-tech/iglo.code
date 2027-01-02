import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { CodexSettings } from "@t3tools/contracts/settings";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeCachedProviderMaintenanceResolution,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { makeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { chatGptModels } from "../CodexChatGptModels.ts";
import { makeCodexManagedRuntime } from "../CodexManagedRuntime.ts";
import { ProviderDriverError } from "../Errors.ts";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  codexViewedIdlePolicy,
  CodexProviderCapabilities,
  enabledSkillNames,
} from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import {
  type CodexAppServerProviderSnapshot,
  checkCodexProviderStatus,
  makePendingCodexProvider,
  probeCodexAppServerProvider,
  probeCodexSkillsForCwd,
} from "../CodexProvider.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import type {
  ProviderDriverCreateInput,
  ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { codexContinuationIdentity, codexSharedConfigChanges } from "./CodexHomeLayout.ts";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import * as HttpClient from "effect/http/HttpClient";
import { makeCodexMaintenanceResolver, withCodexNativeLatestVersion } from "./CodexMaintenance.ts";
const DRIVER = ProviderDriverKind.make("codex");

export const makeManagedCodexProvider = Effect.fn("makeManagedCodexProvider")(function* (
  input: ProviderDriverCreateInput<CodexSettings>,
) {
  const { instanceId, enabled, displayName, accentColor, config } = input;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* ProviderHost.ProviderHost;
  const providerScope = yield* Scope.Scope;
  const runtime = yield* makeCodexManagedRuntime({
    instanceId,
    enabled,
    config,
    environment: yield* mergeProviderInstanceEnvironment(input.environment),
  });
  const continuationIdentity = codexContinuationIdentity(runtime.homeLayout);
  const stamp = withInstanceIdentity({
    instanceId,
    driverKind: DRIVER,
    displayName,
    accentColor,
    continuationGroupKey: continuationIdentity.continuationKey,
  });
  const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
  const updateChecksEnabled = host.settings.get.pipe(
    Effect.map((current) => current.enableProviderUpdateChecks),
    Effect.orElseSucceed(() => true),
  );
  // The device's `codex`, updated through whatever installed it (npm, Homebrew, mise, `codex update`).
  const resolveInstallation = yield* makeCachedProviderMaintenanceResolution(
    resolveProviderMaintenanceCapabilitiesEffect(
      makeCodexMaintenanceResolver(runtime.homeLayout.sharedHomePath),
      {
        binaryPath: "codex",
        env: yield* withVendorCliInstallPath(
          yield* mergeProviderInstanceEnvironment(input.environment),
        ),
        npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
      },
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    ),
  );
  const resolveMaintenance: typeof resolveInstallation = (options) =>
    resolveInstallation(options).pipe(
      Effect.map((capabilities) => withCodexNativeLatestVersion(capabilities, http)),
    );
  const advise = Effect.fn("CodexManagedProvider.advise")(
    function* (snapshot: ServerProvider) {
      const capabilities = yield* resolveMaintenance();
      return yield* enrichProviderSnapshotWithVersionAdvisory(snapshot, capabilities, {
        enableProviderUpdateChecks: yield* updateChecksEnabled,
      });
    },
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
  );
  const setup = { canAuthenticate: true, canInstall: true };
  // An installed device CLI updates through its own channel; only a missing one or an earlier
  // release's copy offers the vendor installer.
  const installedSetup = (source: "managed" | "local") => ({
    canAuthenticate: true,
    canInstall: source === "managed",
  });
  const runtimePaths = {
    homePath: runtime.homeLayout.sharedHomePath,
    shadowHomePath: runtime.homeLayout.mode === "authOverlay" ? runtime.homePath : null,
  };
  const pending = makePendingCodexProvider({ ...config, enabled, customModels: [] }).pipe(
    Effect.map((draft) =>
      stamp({
        ...draft,
        auth: { ...draft.auth, subscriptionSharing: true },
        models: [],
        setup,
        runtimePaths,
        slashCommands: draft.slashCommands.filter((command) => command.name !== "feedback"),
      }),
    ),
  );
  const sharedHomeReady = yield* Deferred.make<void>();
  const check = Effect.gen(function* () {
    const base = yield* pending;
    if (!enabled) return base;
    const resolved = yield* runtime.installation.resolve().pipe(Effect.result);
    if (resolved._tag === "Failure")
      return {
        ...base,
        installed: false,
        models: [],
        message: resolved.failure.detail,
        auth: { status: "unauthenticated" as const },
      };
    const executable = { value: resolved.success };
    const saved = yield* runtime.auth.read.pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(saved) && !saved.value.scopes.includes("chatgpt.tokens.use.direct"))
      return {
        ...base,
        installed: true,
        version: executable.value.version,
        setup: installedSetup(executable.value.source),
        models: [],
        message:
          "Signed in with ChatGPT, but token sharing is disabled. Sign in again and enable token sharing, or use another provider.",
        auth: {
          status: "unauthenticated" as const,
          label: "ChatGPT",
          ...(saved.value.email?.trim() ? { email: saved.value.email.trim() } : {}),
        },
      };
    if (Option.isNone(saved))
      return {
        ...base,
        installed: true,
        version: executable.value.version,
        setup: installedSetup(executable.value.source),
        models: [],
        message: "Sign in with ChatGPT to use Codex.",
        auth: { status: "unauthenticated" as const },
      };
    const usageLimits = {
      checkedAt: base.checkedAt,
      windows: [],
      unavailable: {
        reason: "unsupported" as const,
        message:
          "iglo.code cannot show limits for ChatGPT connections. View your usage in ChatGPT, or use a Codex CLI subscription login to see limits here.",
      },
      externalUsage: { label: "ChatGPT usage", url: "https://chatgpt.com/#settings/Usage" },
    };
    const managedAuth = {
      subscriptionSharing: true,
      profileId: saved.value.clientId,
      status: "authenticated" as const,
      type: "chatgpt",
      label: "ChatGPT",
      ...(saved.value.email?.trim() ? { email: saved.value.email.trim() } : {}),
    };
    return yield* runtime.auth.controller.withAccess!(runtime.resolve).pipe(
      Effect.flatMap((effective) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(sharedHomeReady, undefined);
          let configuredEffort: string | undefined;
          const draft = yield* checkCodexProviderStatus(
            effective.config,
            (probeInput) =>
              probeCodexAppServerProvider(probeInput).pipe(
                Effect.tap((probed: CodexAppServerProviderSnapshot) =>
                  Effect.sync(() => {
                    configuredEffort = probed.reasoningEffort;
                  }),
                ),
              ),
            effective.environment,
            managedAuth,
          ).pipe(Effect.provideService(Scope.Scope, providerScope));
          const credentials = yield* runtime.auth.access;
          // Another server can replace the saved profile while the native probe runs.
          // Never send that account's token with the launch profile's catalog labels.
          if (
            (yield* runtime.auth.profileKey(credentials)) !== effective.revision ||
            (yield* runtime.auth.profileKey(saved.value)) !== effective.revision
          )
            return yield* new ProviderSetupError({
              instanceId,
              operation: "models",
              detail: "The ChatGPT connection changed while checking Codex. Retry.",
            });
          const models = yield* chatGptModels(
            credentials.accessToken,
            draft.models,
            configuredEffort,
          ).pipe(Effect.provideService(HttpClient.HttpClient, http));
          return { ...draft, models };
        }),
      ),
      Effect.map((draft) =>
        stamp({
          ...draft,
          auth: managedAuth,
          version: draft.version ?? executable.value.version,
          usageLimits,
          models: draft.models.map((model) => ({
            ...model,
            ...(model.capabilities
              ? {
                  capabilities: {
                    ...model.capabilities,
                    optionDescriptors: (model.capabilities.optionDescriptors ?? []).filter(
                      (option) => option.id !== "serviceTier",
                    ),
                  },
                }
              : {}),
          })),
          setup: installedSetup(executable.value.source),
          runtimePaths,
          ...(executable.value.source === "managed"
            ? {
                message: `Using a Codex copy an earlier iglo.code release installed at ${executable.value.executablePath}. iglo.code no longer updates it: install Codex on this device to switch.`,
              }
            : {}),
          ...(draft.slashCommands
            ? {
                slashCommands: draft.slashCommands.filter((command) => command.name !== "feedback"),
              }
            : {}),
        }),
      ),
      Effect.catch((error) =>
        runtime.auth.read.pipe(
          Effect.orElseSucceed(() => Option.none()),
          Effect.map((current) => ({
            ...base,
            installed: true,
            version: executable.value.version,
            setup: installedSetup(executable.value.source),
            models: [],
            auth: {
              status:
                Option.isSome(current) && current.value.scopes.includes("chatgpt.tokens.use.direct")
                  ? ("authenticated" as const)
                  : ("unauthenticated" as const),
              label: "ChatGPT",
              ...(Option.isSome(current) &&
              current.value.scopes.includes("chatgpt.tokens.use.direct")
                ? { subscriptionSharing: true, profileId: current.value.clientId }
                : {}),
              ...(Option.isSome(current) && current.value.email?.trim()
                ? { email: current.value.email.trim() }
                : {}),
            },
            ...(Option.isSome(current) && current.value.scopes.includes("chatgpt.tokens.use.direct")
              ? { usageLimits }
              : {}),
            message:
              Option.isNone(current) &&
              error._tag === "ProviderSetupError" &&
              error.operation === "refresh"
                ? error.detail
                : "Could not check Codex right now. Retry, or reconnect in provider settings.",
          })),
        ),
      ),
      Effect.scoped,
    );
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  const snapshot = yield* makeManagedServerProvider({
    resolveMaintenance,
    getSettings: host.settings.get,
    streamSettings: host.settings.changes,
    haveSettingsChanged: () => false,
    initialSnapshot: () => pending,
    checkProvider: check,
    enrichSnapshot: ({ snapshot, publishSnapshot }) =>
      advise(snapshot).pipe(Effect.flatMap(publishSnapshot)),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderDriverError({
          driver: DRIVER,
          instanceId,
          detail: "Could not prepare managed Codex.",
          cause,
        }),
    ),
  );
  yield* runtime.auth.controller.subscribe("managed-codex-snapshot").pipe(
    Stream.filter((state) => ["idle", "succeeded", "failed", "cancelled"].includes(state.phase)),
    // Sign-out interrupts in-flight probes; keep listening for its subsequent idle refresh.
    Stream.runForEach(() => snapshot.refresh.pipe(Effect.ignoreCause({ log: true }))),
    Effect.forkScoped,
  );
  // The first signed-in check creates the shared home; each later check links a new shared config.
  yield* Deferred.await(sharedHomeReady).pipe(
    Effect.andThen(
      codexSharedConfigChanges(runtime.homeLayout).pipe(
        Stream.debounce(Duration.millis(250)),
        Stream.runForEach(() => snapshot.refresh.pipe(Effect.ignoreCause({ log: true }))),
      ),
    ),
    Effect.forkScoped,
  );
  const resolveRuntime = runtime.auth.controller.withAccess!(runtime.resolve);
  // Launch settings bind the refresh command to the signed-in profile. The registry
  // already wraps openSession in withAccess, so resolve without re-entering it.
  const models = snapshot.getSnapshot.pipe(Effect.map((value) => value.models));
  const skillNamesByCwd = new Map<string, ReadonlySet<string>>();
  const orchestrationAdapter = yield* makeLazyProviderAdapter({
    instanceId,
    driver: DRIVER,
    checksVersionAtHandshake: false,
    requiresInstallationWhileRunning: true,
    viewedIdlePolicy: codexViewedIdlePolicy,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
    hasNeedsOwnTurn: true,
    loadModule: () => import("../../orchestration-v2/Adapters/CodexAdapter.ts"),
    create: ({ createCodexAdapter }) =>
      createCodexAdapter(input, {
        onUsageLimits: (update) => snapshot.applyUsageLimits(update),
        models,
        resolveRuntime: runtime.resolve,
        skillNamesByCwd,
      }),
  });
  const nativeGeneration = yield* makeCodexTextGeneration(
    config,
    undefined,
    snapshot.getSnapshot,
    resolveRuntime,
  );
  const protect = <A>(operation: string, effect: Effect.Effect<A, TextGenerationError>) =>
    runtime.auth.controller.withAccess!(effect).pipe(
      Effect.scoped,
      Effect.mapError((cause) =>
        cause._tag === "TextGenerationError"
          ? cause
          : new TextGenerationError({
              operation,
              detail: "detail" in cause ? cause.detail : "Codex text generation failed.",
            }),
      ),
    );
  const textGeneration: ProviderInstance["textGeneration"] = {
    generateThreadCheckpoint: (value) =>
      protect("generateThreadCheckpoint", nativeGeneration.generateThreadCheckpoint!(value)),
    generateCommitMessage: (value) =>
      protect("generateCommitMessage", nativeGeneration.generateCommitMessage(value)),
    generatePrContent: (value) =>
      protect("generatePrContent", nativeGeneration.generatePrContent(value)),
    generateBranchName: (value) =>
      protect("generateBranchName", nativeGeneration.generateBranchName(value)),
    generateThreadTitle: (value) =>
      protect("generateThreadTitle", nativeGeneration.generateThreadTitle(value)),
    generateReviewGuide: (value) =>
      protect("generateReviewGuide", nativeGeneration.generateReviewGuide(value)),
    generateTranscriptionPostProcessing: (value) =>
      protect(
        "generateTranscriptionPostProcessing",
        nativeGeneration.generateTranscriptionPostProcessing(value),
      ),
    classifyBackgroundTask: (value) =>
      protect("classifyBackgroundTask", nativeGeneration.classifyBackgroundTask(value)),
  };
  return {
    instanceId,
    driverKind: DRIVER,
    continuationIdentity,
    displayName,
    accentColor,
    enabled,
    snapshot,
    orchestrationAdapter,
    textGeneration,
    investigatesCheckout: true,
    auth: runtime.auth.controller,
    snapshotForCwd: (cwd: string) =>
      enabled
        ? resolveRuntime.pipe(
            Effect.matchEffect({
              // Signed-out snapshots have an empty inventory; a signed-in runtime failure must fail the scan.
              onFailure: (cause) =>
                snapshot.getSnapshot.pipe(
                  Effect.filterOrFail(
                    (machine) => machine.auth.status === "unauthenticated",
                    () => cause,
                  ),
                ),
              onSuccess: (effective) =>
                probeCodexSkillsForCwd({
                  binaryPath: effective.config.binaryPath,
                  homePath: effective.config.homePath,
                  launchArgs: effective.config.launchArgs,
                  cwd,
                  environment: effective.environment,
                }).pipe(
                  Effect.tap((skills) =>
                    Effect.sync(() => skillNamesByCwd.set(cwd, enabledSkillNames(skills))),
                  ),
                  Effect.zipWith(snapshot.getSnapshot, (skills, draft) => ({ ...draft, skills })),
                ),
            }),
            Effect.scoped,
            Effect.timeout("20 seconds"),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            // Fail instead of returning machine inventory, which the registry would publish as workspace inventory.
            Effect.mapError(
              (cause) =>
                new ProviderDriverError({
                  driver: DRIVER,
                  instanceId,
                  detail: `Failed to probe Codex skills for '${cwd}'`,
                  cause,
                }),
            ),
          )
        : snapshot.getSnapshot,
  } satisfies ProviderInstance;
});
