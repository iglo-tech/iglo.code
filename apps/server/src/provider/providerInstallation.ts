import {
  AntigravitySettings,
  ClaudeSettings,
  CodexSettings,
  ProviderDriverKind,
  type ProviderInstallCancelInput,
  type ProviderInstallState,
  type ProviderInstanceId,
  ProviderSetupError,
  type ProviderSetupInput,
} from "@t3tools/contracts";
import { resolveCommandPath } from "@t3tools/shared/shell";
import type { VendorCliInstallDriver } from "@t3tools/shared/vendorCliInstall";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as CodexInstallation from "./CodexInstallation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as VendorCliInstallation from "./VendorCliInstallation.ts";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";

const ANTIGRAVITY = ProviderDriverKind.make("antigravity");
const CODEX = ProviderDriverKind.make("codex");
const CLAUDE = ProviderDriverKind.make("claudeAgent");
const hasBinaryPath = Schema.is(Schema.Struct({ binaryPath: Schema.String }));
const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);
const decodeAntigravitySettings = Schema.decodeUnknownEffect(AntigravitySettings);
const decodeClaudeSettings = Schema.decodeUnknownEffect(ClaudeSettings);
export interface ChangeOptions {
  /** Provider sync applying a linked environment's change, not a person or agent here. */
  readonly fromSync?: boolean;
}

export interface LocalRuntimeChange {
  readonly driver: ProviderDriverKind;
  readonly present: boolean;
}

/** Whether a managed runtime is installed, as opposed to a CLI on PATH or a custom path. */
export const hasManagedRuntime = (state: ProviderInstallState) =>
  state.installedVersion !== null && state.source !== "local";

export class ProviderInstallation extends Context.Service<
  ProviderInstallation,
  {
    readonly start: (
      input: ProviderSetupInput,
      options?: ChangeOptions,
    ) => Effect.Effect<ProviderInstallState, ProviderSetupError>;
    readonly cancel: (
      input: ProviderInstallCancelInput,
    ) => Effect.Effect<ProviderInstallState, ProviderSetupError>;
    readonly subscribe: (
      input: ProviderSetupInput,
    ) => Stream.Stream<ProviderInstallState, ProviderSetupError>;
    /** The current state and its changes, without the update lookup `subscribe` starts. */
    readonly changes: (
      input: ProviderSetupInput,
    ) => Stream.Stream<ProviderInstallState, ProviderSetupError>;
    readonly remove: (
      input: ProviderSetupInput,
      options?: ChangeOptions,
    ) => Effect.Effect<ProviderInstallState, ProviderSetupError>;
    /**
     * A person or agent here installed (once it succeeded) or removed a managed runtime.
     * Changes made for provider sync are left out, so they are never shared back.
     */
    readonly subscribeLocalChanges: Effect.Effect<
      Stream.Stream<LocalRuntimeChange>,
      never,
      Scope.Scope
    >;
  }
>()("t3/provider/providerInstallation") {}

type InstallationError =
  | AntigravityInstallation.AntigravityInstallationError
  | CodexInstallation.CodexInstallationError
  | VendorCliInstallation.VendorCliInstallationError;

/** One instance's installer: T3's managed download, or the vendor's own script. */
interface InstallRoute {
  readonly start: Effect.Effect<ProviderInstallState, InstallationError>;
  readonly cancel: (operationId: string) => Effect.Effect<ProviderInstallState, InstallationError>;
  readonly state: Effect.Effect<ProviderInstallState>;
  readonly changes: Stream.Stream<ProviderInstallState>;
  readonly checkForUpdate: Effect.Effect<void>;
  readonly remove:
    | ((
        protectedPaths: ReadonlyArray<string>,
      ) => Effect.Effect<ProviderInstallState, InstallationError>)
    | undefined;
}

const make = Effect.fn("makeProviderInstallation")(function* () {
  const antigravityInstallation = yield* AntigravityInstallation.AntigravityInstallation;
  const codexInstallation = yield* CodexInstallation.CodexInstallation;
  const vendorInstallation = yield* VendorCliInstallation.VendorCliInstallation;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const localChanges = yield* PubSub.unbounded<LocalRuntimeChange>();
  // A start during a running install joins it, so one operation is watched once whichever
  // instance asked.
  const watchedOperations = new Map<string, { local: boolean; readonly newRuntime: boolean }>();

  const readEntries = Effect.fn("ProviderInstallation.readEntries")(function* (
    instanceId: ProviderInstanceId,
    operation: string,
  ) {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderSetupError({
            instanceId,
            operation,
            detail: "Could not read provider installation settings.",
            cause,
          }),
      ),
    );
    return deriveProviderInstanceConfigMap(current);
  });

  const managedRoute = <E extends InstallationError>(installation: {
    readonly start: Effect.Effect<ProviderInstallState, E>;
    readonly cancel: (operationId: string) => Effect.Effect<ProviderInstallState, E>;
    readonly changes: Stream.Stream<ProviderInstallState>;
    readonly checkForUpdate: Effect.Effect<void>;
    readonly state: Effect.Effect<ProviderInstallState>;
    readonly remove: (protectedPaths?: ReadonlyArray<string>) => Effect.Effect<void, E>;
  }): InstallRoute => ({
    start: installation.start,
    cancel: installation.cancel,
    state: installation.state,
    changes: installation.changes,
    checkForUpdate: installation.checkForUpdate,
    remove: (protectedPaths) =>
      installation.remove(protectedPaths).pipe(Effect.andThen(installation.state)),
  });

  const vendorRoute = (driver: VendorCliInstallDriver, env: NodeJS.ProcessEnv): InstallRoute => ({
    start: vendorInstallation.start({ driver, env }),
    cancel: (operationId) => vendorInstallation.cancel(driver, operationId),
    state: vendorInstallation.state(driver),
    changes: vendorInstallation.changes(driver),
    checkForUpdate: Effect.void,
    remove: undefined,
  });

  const requireRoute = Effect.fn("ProviderInstallation.requireRoute")(function* (
    instanceId: ProviderInstanceId,
    operation: string,
    refuseCustomExecutable = false,
  ) {
    const instance = yield* instances.getInstance(instanceId);
    const driver = instance?.driverKind;
    if (driver !== ANTIGRAVITY && driver !== CODEX && driver !== CLAUDE) {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail: "Installation is not available for this provider instance.",
      });
    }
    const entries = yield* readEntries(instanceId, operation);
    const entry = entries[instanceId];
    const invalidConfig = () =>
      new ProviderSetupError({
        instanceId,
        operation,
        detail: "The provider instance configuration is invalid.",
      });
    const customExecutable = () =>
      new ProviderSetupError({
        instanceId,
        operation,
        detail:
          "This instance uses a custom executable. Clear its binary path to manage installation in iglo.code.",
      });
    // The vendor scripts install into these folders, so their verify step must look there too.
    const env = yield* withVendorCliInstallPath(
      yield* mergeProviderInstanceEnvironment(entry?.environment),
    );
    if (driver === CODEX) {
      const config = yield* decodeCodexSettings(entry?.config ?? {}).pipe(
        Effect.mapError(invalidConfig),
      );
      const binaryPath = config.binaryPath.trim();
      if (refuseCustomExecutable && binaryPath && binaryPath !== "codex") {
        return yield* customExecutable();
      }
      // Managed setup keeps T3's private download; any other Codex uses OpenAI's script.
      return config.setupMode === "managed"
        ? { driver, route: managedRoute(codexInstallation) }
        : { driver, route: vendorRoute("codex", env) };
    }
    if (driver === CLAUDE) {
      const config = yield* decodeClaudeSettings(entry?.config ?? {}).pipe(
        Effect.mapError(invalidConfig),
      );
      const binaryPath = config.binaryPath.trim();
      if (refuseCustomExecutable && binaryPath && binaryPath !== "claude") {
        return yield* customExecutable();
      }
      return { driver, route: vendorRoute("claudeAgent", env) };
    }
    const config = yield* decodeAntigravitySettings(entry?.config ?? {}).pipe(
      Effect.mapError(invalidConfig),
    );
    if (refuseCustomExecutable && config.binaryPath) return yield* customExecutable();
    // iglo.code runs only its own Antigravity install, never an `agy` the vendor script puts on PATH.
    return { driver, route: managedRoute(antigravityInstallation) };
  });

  const failure = (instanceId: ProviderInstanceId) => (error: InstallationError) =>
    new ProviderSetupError({ instanceId, operation: error.operation, detail: error.detail });

  // Every instance without a custom executable runs the one managed runtime, so an install
  // replaces the runtime behind all of their model lists, not only the instance that asked.
  const checkManagedRuntimeInstances = Effect.fn(
    "ProviderInstallation.checkManagedRuntimeInstances",
  )(function* () {
    const entries = deriveProviderInstanceConfigMap(yield* settings.getSettings);
    for (const instance of yield* instances.listInstances) {
      if (instance.driverKind !== ANTIGRAVITY || !instance.enabled || !instance.refreshModels) {
        continue;
      }
      const config = yield* decodeAntigravitySettings(
        entries[instance.instanceId]?.config ?? {},
      ).pipe(Effect.option);
      if (Option.isNone(config) || config.value.binaryPath) continue;
      yield* instance.refreshModels().pipe(Effect.ignore({ log: true }));
      yield* providers.refreshInstance(instance.instanceId);
    }
  });

  const refreshDriverInstances = Effect.fn("ProviderInstallation.refreshDriverInstances")(
    function* (driver: ProviderDriverKind) {
      const all = yield* instances.listInstances;
      yield* Effect.forEach(
        all.filter((instance) => instance.driverKind === driver),
        (instance) => providers.refreshInstance(instance.instanceId),
        { discard: true },
      );
    },
  );

  const succeededOnce = (changes: Stream.Stream<ProviderInstallState>) =>
    changes.pipe(
      Stream.filter((state) => state.operationId !== null && state.phase === "succeeded"),
      Stream.changesWith((previous, next) => previous.operationId === next.operationId),
    );

  // Watched for the server's lifetime: the provider update flow starts installs too, and one
  // can finish while every client is disconnected. An operation is checked once.
  yield* antigravityInstallation.changes.pipe(
    succeededOnce,
    Stream.runForEach(() => checkManagedRuntimeInstances().pipe(Effect.ignore({ log: true }))),
    Effect.forkIn(scope),
  );
  // A vendor script finished: re-probe so instances report the new CLI without a restart.
  for (const [vendorDriver, driver] of [
    ["claudeAgent", CLAUDE],
    ["codex", CODEX],
  ] as const) {
    yield* vendorInstallation.changes(vendorDriver).pipe(
      succeededOnce,
      Stream.runForEach(() => refreshDriverInstances(driver).pipe(Effect.ignore({ log: true }))),
      Effect.forkIn(scope),
    );
  }

  const start = Effect.fn("ProviderInstallation.start")(function* (
    input: ProviderSetupInput,
    options?: ChangeOptions,
  ) {
    const { route, driver } = yield* requireRoute(input.instanceId, "install", true);
    // An update or re-check of a runtime already here is not a change worth sharing.
    const hadRuntime = hasManagedRuntime(yield* route.state);
    const started = yield* route.start.pipe(Effect.mapError(failure(input.instanceId)));
    const operationId = started.operationId;
    if (operationId !== null) {
      const watching = watchedOperations.get(operationId);
      if (watching !== undefined) {
        // A start during a running install joins it; a person or agent joining makes it local.
        if (options?.fromSync !== true) watching.local = true;
      } else {
        const watch = { local: options?.fromSync !== true, newRuntime: !hadRuntime };
        watchedOperations.set(operationId, watch);
        // One watch per install, which outlives the request and may finish while every client
        // is disconnected.
        yield* route.changes.pipe(
          Stream.filter(
            (state) =>
              state.operationId !== operationId ||
              state.phase === "succeeded" ||
              state.phase === "failed" ||
              state.phase === "cancelled",
          ),
          Stream.runHead,
          Effect.flatMap((result) =>
            Option.isSome(result) &&
            result.value.operationId === operationId &&
            result.value.phase === "succeeded" &&
            hasManagedRuntime(result.value) &&
            watch.local &&
            watch.newRuntime
              ? // Shared only once it worked, so a failed or cancelled install spreads nowhere.
                PubSub.publish(localChanges, { driver, present: true })
              : Effect.void,
          ),
          Effect.ignore({ log: true }),
          Effect.ensuring(Effect.sync(() => watchedOperations.delete(operationId))),
          Effect.forkIn(scope),
        );
      }
    }
    return started;
  });

  const cancel = Effect.fn("ProviderInstallation.cancel")(function* (
    input: ProviderInstallCancelInput,
  ) {
    const { route } = yield* requireRoute(input.instanceId, "cancel-install");
    return yield* route.cancel(input.operationId).pipe(Effect.mapError(failure(input.instanceId)));
  });

  // Watching an installation is when its owner can act on an update, so the
  // lookup runs then, in the background, unless update checks are off.
  const subscribe = (input: ProviderSetupInput) =>
    Stream.unwrap(
      requireRoute(input.instanceId, "observe-install").pipe(
        Effect.tap(({ route }) =>
          settings.getSettings.pipe(
            Effect.flatMap((current) =>
              current.enableProviderUpdateChecks
                ? Effect.forkDetach(route.checkForUpdate)
                : Effect.void,
            ),
            Effect.ignore,
          ),
        ),
        Effect.map(({ route }) => route.changes),
      ),
    );

  const changes = (input: ProviderSetupInput) =>
    Stream.unwrap(
      requireRoute(input.instanceId, "observe-install").pipe(
        Effect.map(({ route }) => route.changes),
      ),
    );

  const remove = Effect.fn("ProviderInstallation.remove")(function* (
    input: ProviderSetupInput,
    options?: ChangeOptions,
  ) {
    const { route, driver } = yield* requireRoute(input.instanceId, "remove-install", true);
    if (!route.remove) {
      return yield* new ProviderSetupError({
        instanceId: input.instanceId,
        operation: "remove-install",
        detail:
          "iglo.code did not install this CLI, so it cannot remove it. Use the vendor's uninstall steps.",
      });
    }
    const entries = yield* readEntries(input.instanceId, "remove-install");
    const protectedPaths = yield* Effect.forEach(
      Object.values(entries),
      Effect.fnUntraced(function* (entry) {
        if (!hasBinaryPath(entry.config) || !entry.config.binaryPath.trim()) {
          return [];
        }
        const binaryPath = entry.config.binaryPath.trim();
        const resolved = yield* resolveCommandPath(binaryPath, {
          env: yield* mergeProviderInstanceEnvironment(entry.environment),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        return resolved === null ? [binaryPath] : [binaryPath, resolved];
      }),
    );
    const hadManagedRuntime = hasManagedRuntime(yield* route.state);
    const state = yield* route
      .remove(protectedPaths.flat())
      .pipe(Effect.mapError(failure(input.instanceId)));
    // Only a removal that removed something is shared.
    if (options?.fromSync !== true && hadManagedRuntime) {
      yield* PubSub.publish(localChanges, { driver, present: false });
    }
    yield* refreshDriverInstances(driver);
    return state;
  });

  return {
    start,
    cancel,
    subscribe,
    changes,
    remove,
    // Subscribed when called, so nothing published after it is missed.
    subscribeLocalChanges: Effect.map(PubSub.subscribe(localChanges), Stream.fromSubscription),
  };
});

export const layer = Layer.effect(ProviderInstallation, make());
