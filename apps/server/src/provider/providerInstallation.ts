import {
  AntigravitySettings,
  CodexSettings,
  ProviderDriverKind,
  type ProviderInstallCancelInput,
  type ProviderInstallState,
  type ProviderInstanceId,
  ProviderSetupError,
  type ProviderSetupInput,
} from "@t3tools/contracts";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as CodexInstallation from "./CodexInstallation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";

const ANTIGRAVITY = ProviderDriverKind.make("antigravity");
const hasBinaryPath = Schema.is(Schema.Struct({ binaryPath: Schema.String }));
const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);
const decodeAntigravitySettings = Schema.decodeUnknownEffect(AntigravitySettings);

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

const make = Effect.fn("makeProviderInstallation")(function* () {
  const antigravityInstallation = yield* AntigravityInstallation.AntigravityInstallation;
  const codexInstallation = yield* CodexInstallation.CodexInstallation;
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
        () =>
          new ProviderSetupError({
            instanceId,
            operation,
            detail: "Could not read provider installation settings.",
          }),
      ),
    );
    return deriveProviderInstanceConfigMap(current);
  });

  const requireInstance = Effect.fn("ProviderInstallation.requireInstance")(function* (
    instanceId: ProviderInstanceId,
    operation: string,
    managedOnly = false,
  ) {
    const instance = yield* instances.getInstance(instanceId);
    const isCodex = instance?.driverKind === ProviderDriverKind.make("codex");
    if (instance?.driverKind !== ANTIGRAVITY && !isCodex) {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail: "Managed installation is not available for this provider instance.",
      });
    }
    const installation = isCodex ? codexInstallation : antigravityInstallation;
    const entries = yield* readEntries(instanceId, operation);
    const invalidConfig = () =>
      new ProviderSetupError({
        instanceId,
        operation,
        detail: "The provider instance configuration is invalid.",
      });
    const config = isCodex
      ? yield* decodeCodexSettings(entries[instanceId]?.config ?? {}).pipe(
          Effect.mapError(invalidConfig),
        )
      : yield* decodeAntigravitySettings(entries[instanceId]?.config ?? {}).pipe(
          Effect.mapError(invalidConfig),
        );
    if (isCodex && (!("setupMode" in config) || config.setupMode !== "managed")) {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail: "Choose managed setup to install Codex in iglo.code.",
      });
    }
    if (managedOnly && config.binaryPath && (!isCodex || config.binaryPath !== "codex")) {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail:
          "This instance uses a custom executable. Clear its binary path to manage installation in iglo.code.",
      });
    }
    return { installation, driver: instance.driverKind };
  });

  const failure =
    (instanceId: ProviderInstanceId) =>
    (
      error:
        | AntigravityInstallation.AntigravityInstallationError
        | CodexInstallation.CodexInstallationError,
    ) =>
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

  // Watched for the server's lifetime: the provider update flow starts installs too, and one
  // can finish while every client is disconnected. An operation is checked once.
  yield* antigravityInstallation.changes.pipe(
    Stream.filter((state) => state.operationId !== null && state.phase === "succeeded"),
    Stream.changesWith((previous, next) => previous.operationId === next.operationId),
    Stream.runForEach(() => checkManagedRuntimeInstances().pipe(Effect.ignore({ log: true }))),
    Effect.forkIn(scope),
  );

  const start = Effect.fn("ProviderInstallation.start")(function* (
    input: ProviderSetupInput,
    options?: ChangeOptions,
  ) {
    const { installation, driver } = yield* requireInstance(input.instanceId, "install", true);
    // An update or re-check of a runtime already here is not a change worth sharing.
    const hadRuntime = hasManagedRuntime(yield* installation.state);
    const started = yield* installation.start.pipe(Effect.mapError(failure(input.instanceId)));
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
        yield* installation.changes.pipe(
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
    const { installation } = yield* requireInstance(input.instanceId, "cancel-install");
    return yield* installation
      .cancel(input.operationId)
      .pipe(Effect.mapError(failure(input.instanceId)));
  });

  const changes = (input: ProviderSetupInput) =>
    Stream.unwrap(
      requireInstance(input.instanceId, "observe-install").pipe(
        Effect.map(({ installation }) => installation.changes),
      ),
    );

  // Watching an installation is when its owner can act on an update, so the
  // lookup runs then, in the background, unless update checks are off.
  const subscribe = (input: ProviderSetupInput) =>
    Stream.unwrap(
      requireInstance(input.instanceId, "observe-install").pipe(
        Effect.tap(({ installation }) =>
          settings.getSettings.pipe(
            Effect.flatMap((current) =>
              current.enableProviderUpdateChecks
                ? Effect.forkDetach(installation.checkForUpdate)
                : Effect.void,
            ),
            Effect.ignore,
          ),
        ),
        Effect.map(({ installation }) => installation.changes),
      ),
    );

  const remove = Effect.fn("ProviderInstallation.remove")(function* (
    input: ProviderSetupInput,
    options?: ChangeOptions,
  ) {
    const { installation, driver } = yield* requireInstance(
      input.instanceId,
      "remove-install",
      true,
    );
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
    const hadManagedRuntime = hasManagedRuntime(yield* installation.state);
    yield* installation
      .remove(protectedPaths.flat())
      .pipe(Effect.mapError(failure(input.instanceId)));
    // Only a removal that removed something is shared.
    if (options?.fromSync !== true && hadManagedRuntime) {
      yield* PubSub.publish(localChanges, { driver, present: false });
    }
    const allInstances = yield* instances.listInstances;
    yield* Effect.forEach(
      allInstances.filter((instance) => instance.driverKind === driver),
      (instance) => providers.refreshInstance(instance.instanceId),
      { discard: true },
    );
    return yield* installation.state;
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
