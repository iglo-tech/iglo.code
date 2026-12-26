import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type ProviderInstallCancelInput,
  type ProviderInstallState,
  type ProviderSetupInput,
  ProviderSetupError,
} from "@t3tools/contracts/providerSetup";
import {
  type VendorCliInstallDriver,
  isVendorCliInstallDriver,
  VENDOR_CLI_INSTALL_DRIVERS,
  vendorCliBinary,
} from "@t3tools/shared/vendorCliInstall";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ServerSettings from "../serverSettings.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as VendorCliInstallation from "./VendorCliInstallation.ts";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";

const hasBinaryPath = Schema.is(Schema.Struct({ binaryPath: Schema.String }));

/**
 * Installs a provider's CLI with the vendor's own command, on this device, where that command
 * normally puts it. iglo.code keeps no install of its own: a CLI already on PATH is left as is,
 * and updates run through the provider's own update path (see `ProviderMaintenanceRunner`).
 */
export class ProviderInstallation extends Context.Service<
  ProviderInstallation,
  {
    readonly start: (
      input: ProviderSetupInput,
    ) => Effect.Effect<ProviderInstallState, ProviderSetupError>;
    readonly cancel: (
      input: ProviderInstallCancelInput,
    ) => Effect.Effect<ProviderInstallState, ProviderSetupError>;
    readonly subscribe: (
      input: ProviderSetupInput,
    ) => Stream.Stream<ProviderInstallState, ProviderSetupError>;
    /** Whether this driver has an official install command iglo.code can run. */
    readonly canInstall: (driver: string) => driver is VendorCliInstallDriver;
  }
>()("t3/provider/providerInstallation") {}

const make = Effect.fn("makeProviderInstallation")(function* () {
  const vendorInstallation = yield* VendorCliInstallation.VendorCliInstallation;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const scope = yield* Effect.scope;

  const requireRoute = Effect.fn("ProviderInstallation.requireRoute")(function* (
    instanceId: ProviderInstanceId,
    operation: string,
    refuseCustomExecutable = false,
  ) {
    const instance = yield* instances.getInstance(instanceId);
    const driver = instance?.driverKind;
    if (driver === undefined || !isVendorCliInstallDriver(driver)) {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail: "This provider has no official installer iglo.code can run.",
      });
    }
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
    const entry = deriveProviderInstanceConfigMap(current)[instanceId];
    const binaryPath = hasBinaryPath(entry?.config) ? entry.config.binaryPath.trim() : "";
    // The vendor installer puts its CLI on PATH by name, so it cannot fill a custom path.
    if (refuseCustomExecutable && binaryPath && binaryPath !== vendorCliBinary(driver)) {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail: `This instance uses the executable at ${binaryPath}. Install or update it there yourself, or clear Command in its settings.`,
      });
    }
    // The vendor scripts install into these folders, so their verify step must look there too.
    const env = yield* withVendorCliInstallPath(
      yield* mergeProviderInstanceEnvironment(entry?.environment),
    );
    return { driver, env };
  });

  const failure = (instanceId: ProviderInstanceId) => (error: { readonly detail: string }) =>
    new ProviderSetupError({ instanceId, operation: "install", detail: error.detail });

  const refreshDriverInstances = Effect.fn("ProviderInstallation.refreshDriverInstances")(
    function* (driver: string) {
      const all = yield* instances.listInstances;
      yield* Effect.forEach(
        all.filter((instance) => instance.driverKind === driver),
        (instance) => providers.refreshInstance(instance.instanceId),
        { discard: true },
      );
    },
  );

  // A finished install re-probes every instance of the driver, even with no client connected.
  for (const driver of VENDOR_CLI_INSTALL_DRIVERS) {
    yield* vendorInstallation.changes(driver).pipe(
      Stream.filter((state) => state.operationId !== null && state.phase === "succeeded"),
      Stream.changesWith((previous, next) => previous.operationId === next.operationId),
      Stream.runForEach(() => refreshDriverInstances(driver).pipe(Effect.ignore({ log: true }))),
      Effect.forkIn(scope),
    );
  }

  const start = Effect.fn("ProviderInstallation.start")(function* (input: ProviderSetupInput) {
    const { driver, env } = yield* requireRoute(input.instanceId, "install", true);
    return yield* vendorInstallation
      .start({ driver, env })
      .pipe(Effect.mapError(failure(input.instanceId)));
  });

  const cancel = Effect.fn("ProviderInstallation.cancel")(function* (
    input: ProviderInstallCancelInput,
  ) {
    const { driver } = yield* requireRoute(input.instanceId, "cancel-install");
    return yield* vendorInstallation
      .cancel(driver, input.operationId)
      .pipe(Effect.mapError(failure(input.instanceId)));
  });

  const subscribe = (input: ProviderSetupInput) =>
    Stream.unwrap(
      requireRoute(input.instanceId, "observe-install").pipe(
        Effect.map(({ driver }) => vendorInstallation.changes(driver)),
      ),
    );

  return {
    start,
    cancel,
    subscribe,
    canInstall: isVendorCliInstallDriver,
  };
});

export const layer = Layer.effect(ProviderInstallation, make());
