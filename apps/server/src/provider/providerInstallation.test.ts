import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstallState } from "@t3tools/contracts/providerSetup";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as ServerSettings from "../serverSettings.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as ProviderRegistryMock from "./testUtils/providerRegistryMock.ts";
import * as VendorCliInstallation from "./VendorCliInstallation.ts";

const instanceId = ProviderInstanceId.make("antigravity");
const driver = ProviderDriverKind.make("antigravity");
const state: ProviderInstallState = {
  driver,
  operationId: null,
  phase: "idle",
  downloadedBytes: 0,
  totalBytes: null,
  version: null,
  installedVersion: null,
  message: null,
};

function instance(kind = driver, id = instanceId): ProviderInstance {
  return {
    instanceId: id,
    driverKind: kind,
    enabled: false,
    displayName: undefined,
    continuationIdentity: { driverKind: kind, continuationKey: instanceId },
    get orchestrationAdapter(): never {
      throw new Error("Installation must not start a provider session.");
    },
    get snapshot(): never {
      throw new Error("Installation routing must not probe the provider.");
    },
    get textGeneration(): never {
      throw new Error("Installation must not generate text.");
    },
  };
}

const makeHarness = Effect.fn("providerInstallation.test.makeHarness")(function* (
  input: {
    instance?: ProviderInstance;
    settings?: Parameters<typeof ServerSettings.layerTest>[0];
    /** The states an install passes through, whoever started it. */
    installStates?: ReadonlyArray<ProviderInstallState>;
  } = {},
) {
  const calls: string[] = [];
  const observed = yield* Deferred.make<void>();
  const configured = input.instance ?? instance();
  const dependencies = Layer.mergeAll(
    ServerSettings.layerTest(input.settings),
    Layer.effect(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      Effect.gen(function* () {
        const changes = yield* PubSub.unbounded<void>();
        return ProviderInstanceRegistry.ProviderInstanceRegistry.of({
          getInstance: (id) =>
            Effect.succeed(id === configured.instanceId ? configured : undefined),
          listInstances: Effect.succeed([configured]),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.fromPubSub(changes),
          subscribeChanges: PubSub.subscribe(changes),
        });
      }),
    ),
    Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        return ProviderRegistry.ProviderRegistry.of({
          ...registry,
          refreshInstance: () =>
            Effect.sync(() => {
              calls.push("refresh");
              return [];
            }),
        });
      }),
    ).pipe(Layer.provide(ProviderRegistryMock.layer())),
    Layer.succeed(
      VendorCliInstallation.VendorCliInstallation,
      VendorCliInstallation.VendorCliInstallation.of({
        start: (installInput) =>
          Effect.sync(() => {
            calls.push(`vendor-start:${installInput.driver}`);
            return { ...state, driver: ProviderDriverKind.make(installInput.driver) };
          }),
        cancel: (vendorDriver) =>
          Effect.fail(
            new VendorCliInstallation.VendorCliInstallationError({
              driver: vendorDriver,
              operation: "cancel",
              detail: "This installation is no longer current.",
            }),
          ),
        state: (vendorDriver) =>
          Effect.succeed({
            ...state,
            driver: ProviderDriverKind.make(vendorDriver),
            phase: "idle",
          }),
        // Ends after its last state is handled, so `observed` marks the end of the service's watch.
        changes: (vendorDriver) =>
          vendorDriver === driver
            ? Stream.fromIterable(input.installStates ?? [state]).pipe(
                Stream.ensuring(Deferred.succeed(observed, undefined)),
              )
            : Stream.empty,
      }),
    ),
  );
  const context = yield* Layer.build(ProviderInstallation.layer.pipe(Layer.provide(dependencies)));
  const router = yield* Effect.service(ProviderInstallation.ProviderInstallation).pipe(
    Effect.provide(context),
  );
  return {
    router,
    calls,
    observed,
  };
});

const installed = (operationId: string, phase: ProviderInstallState["phase"]) => ({
  ...state,
  operationId,
  phase,
  installedVersion: phase === "succeeded" ? "1.5.8" : null,
});

describe("provider installation routing", () => {
  it.effect.each([
    { phase: "succeeded", expected: ["refresh"] },
    { phase: "failed", expected: [] },
    { phase: "cancelled", expected: [] },
  ] as const)(
    "re-probes the driver's instances once after an install is $phase",
    ({ phase, expected }) =>
      Effect.gen(function* () {
        // No client starts this install: the provider update flow runs the installer itself.
        const harness = yield* makeHarness({
          installStates: [
            installed("install-1", "downloading"),
            installed("install-1", phase),
            { ...installed("install-1", phase), version: "1.5.8" },
          ],
        });
        yield* Deferred.await(harness.observed);
        assert.deepEqual(harness.calls, [...expected]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { kind: "claudeAgent", config: {} },
    { kind: "claudeAgent", config: { binaryPath: "claude" } },
    { kind: "codex", config: { setupMode: "existing" } },
    { kind: "codex", config: { setupMode: "managed" } },
    { kind: "antigravity", config: {} },
    { kind: "opencode", config: {} },
    { kind: "pi", config: {} },
  ] as const)("installs $kind with $config through the vendor's installer", ({ kind, config }) =>
    Effect.gen(function* () {
      const id = ProviderInstanceId.make(kind);
      const harness = yield* makeHarness({
        instance: instance(ProviderDriverKind.make(kind), id),
        settings: {
          providerInstances: { [id]: { driver: ProviderDriverKind.make(kind), config } },
        },
      });
      yield* harness.router.start({ instanceId: id });
      assert.deepEqual(harness.calls, [`vendor-start:${kind}`]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    {
      kind: "claudeAgent",
      binaryPath: "/opt/claude/bin/claude",
      detail: "Install or update it there yourself",
    },
    { kind: "codex", binaryPath: "~/bin/codex", detail: "Install or update it there yourself" },
    { kind: "cursor", binaryPath: "", detail: "no official installer" },
  ])("refuses to install $kind with binaryPath '$binaryPath'", ({ kind, binaryPath, detail }) =>
    Effect.gen(function* () {
      const id = ProviderInstanceId.make(kind);
      const harness = yield* makeHarness({
        instance: instance(ProviderDriverKind.make(kind), id),
        settings: {
          providerInstances: {
            [id]: { driver: ProviderDriverKind.make(kind), config: { binaryPath } },
          },
        },
      });
      const error = yield* Effect.flip(harness.router.start({ instanceId: id }));
      assert.include(error.detail, detail);
      assert.deepEqual(harness.calls, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
