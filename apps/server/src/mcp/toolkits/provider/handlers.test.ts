import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  OrchestratorMcpFailure,
  type PeerLinkSummary,
  type ProviderFleetSyncState,
  ProviderDriverKind,
  type ProviderAuthState,
  type ProviderInstallState,
  ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import * as ProviderAuthService from "../../../provider/ProviderAuthService.ts";
import * as ProviderFleetSync from "../../../provider/ProviderFleetSync.ts";
import * as ProviderInstallation from "../../../provider/providerInstallation.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProviderMaintenanceRunner from "../../../provider/providerMaintenanceRunner.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as ProviderHandlers from "./handlers.ts";
import { ProviderToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:here");
const linkedEnvironmentId = EnvironmentId.make("environment:workhorse");
const threadId = ThreadId.make("thread:provider");
const antigravity = ProviderInstanceId.make("antigravity");
const claude = ProviderInstanceId.make("claude");

const provider = (overrides: Partial<ServerProvider> & Pick<ServerProvider, "instanceId">) =>
  ({
    driver: ProviderDriverKind.make(overrides.instanceId),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-28T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  }) satisfies ServerProvider;

const installState = (overrides: Partial<ProviderInstallState>): ProviderInstallState => ({
  driver: ProviderDriverKind.make("antigravity"),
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

const authState = (overrides: Partial<ProviderAuthState>): ProviderAuthState => ({
  instanceId: antigravity,
  phase: "idle",
  flowId: null,
  authorizationUrl: null,
  expiresAt: null,
  message: null,
  ...overrides,
});

interface Harness {
  readonly runtimeMode?: RuntimeMode;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly installChanges?: ReadonlyArray<ProviderInstallState>;
  readonly authChanges?: ReadonlyArray<ProviderAuthState>;
  readonly client?: McpInvocationContext.McpClientCaller;
  readonly updateState?: ServerProvider["updateState"];
  readonly links?: ReadonlyArray<PeerLinkSummary>;
  readonly linkOrigin?: {
    readonly sessionId: string;
    readonly label: string;
    readonly access: "auto-accept-edits";
  };
}

const SYNC_STATE: ProviderFleetSyncState = {
  enabled: true,
  localOnly: [],
  records: [],
  outcomes: [],
};

const run = <A>(
  harness: Harness,
  body: (
    call: (name: string, params: Record<string, unknown>) => Effect.Effect<unknown>,
    log: Array<string>,
  ) => Effect.Effect<A>,
) => {
  const log: Array<string> = [];
  const savedEnabled = new Map<string, boolean | undefined>();
  const installChanges = harness.installChanges ?? [installState({})];
  const authChanges = harness.authChanges ?? [authState({})];
  const layerDependencies = Layer.mergeAll(
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "provider:test",
      thread: {
        threadId,
        providerSessionId: "provider:test",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: harness.client,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () =>
        Effect.succeed({
          ...liveThreadShell(threadId, { runtimeMode: harness.runtimeMode ?? "full-access" }),
          ...(harness.linkOrigin === undefined ? {} : { linkOrigin: harness.linkOrigin }),
        }),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(harness.providers),
      refresh: () => Effect.sync(() => (log.push("refresh"), harness.providers)),
      refreshInstance: (instanceId) =>
        Effect.sync(() => (log.push(`refreshInstance:${instanceId}`), harness.providers)),
    }),
    Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
      subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
        Effect.tap(PubSub.subscribe(pubsub), () => PubSub.publish(pubsub, undefined)),
      ),
      getInstance: (instanceId) =>
        Effect.succeed({
          enabled: savedEnabled.get(instanceId),
          refreshModels: () => Effect.sync(() => void log.push(`refreshModels:${instanceId}`)),
          auth: {
            credentialBinding: {
              // "codex-work" shares the calling thread's ("codex") sign-in.
              key: `binding:${instanceId === "codex-work" ? "codex" : instanceId}`,
              owner: "provider",
            },
          },
        } as never),
    }),
    Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      // The instance registry rebuilds after each write; the mock answers at once.
      updateProviderInstance: (mutation) =>
        Effect.sync(() => {
          log.push(
            `settings:${mutation.instanceId}:${mutation.operation === "upsert" ? mutation.instance.enabled : "-"}`,
          );
          if (mutation.operation !== "upsert") return DEFAULT_SERVER_SETTINGS;
          savedEnabled.set(mutation.instanceId, mutation.instance.enabled);
          return {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: { [mutation.instanceId]: mutation.instance },
          };
        }),
    }),
    Layer.mock(ProviderInstallation.ProviderInstallation)({
      start: () => Effect.sync(() => (log.push("install.start"), installChanges[0]!)),
      changes: () => Stream.fromIterable(installChanges),
      remove: () =>
        Effect.sync(() => (log.push("install.remove"), installState({ phase: "idle" }))),
      cancel: ({ operationId }) =>
        Effect.sync(
          () => (log.push(`install.cancel:${operationId}`), installState({ phase: "cancelled" })),
        ),
    }),
    Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({
      updateProvider: (target) =>
        Effect.sync(() => {
          log.push(`update:${typeof target === "string" ? target : target.instanceId}`);
          return {
            providers: harness.providers.map((entry) =>
              harness.updateState === undefined
                ? entry
                : { ...entry, updateState: harness.updateState },
            ),
          };
        }),
    }),
    Layer.mock(ProviderAuthService.ProviderAuthService)({
      subscribe: (_input, owner) => {
        log.push(`auth.subscribe:${owner}`);
        return Stream.fromIterable(authChanges);
      },
      start: (input, owner) =>
        Effect.sync(() => {
          log.push(`auth.start:${input.methodId ?? "-"}:${owner}`);
          return authState({ phase: "starting", flowId: "flow-1" });
        }),
      respond: (input) =>
        Effect.sync(() => {
          log.push(`auth.respond:${JSON.stringify(input.response)}`);
          return authState({ phase: "succeeded", flowId: "flow-1" });
        }),
      complete: (input) =>
        Effect.sync(() => {
          log.push(`auth.complete:${input.callbackUrl}`);
          return authState({ phase: "succeeded", flowId: "flow-1" });
        }),
      cancel: (input) =>
        Effect.sync(() => {
          log.push(`auth.cancel:${input.flowId}`);
          return authState({ phase: "cancelled" });
        }),
      logout: () =>
        Effect.sync(() => {
          log.push("auth.logout");
          return authState({ phase: "idle", message: "Signed out." });
        }),
    }),
    Layer.mock(ProviderFleetSync.ProviderFleetSync)({
      state: Effect.succeed(SYNC_STATE),
      recordLocalChange: (driver, present) =>
        Effect.sync(() => void log.push(`record:${driver}:${present}`)),
    }),
    Layer.mock(PeerLinks.PeerLinks)({
      enabled: Effect.succeed(true),
      names: Effect.succeed(
        (harness.links ?? []).map(({ environmentId, label }) => ({ environmentId, label })),
      ),
      // Only the reachable link holds a full-access session here in these tests.
      holdsSessionHere: (environmentId) => Effect.succeed(environmentId === linkedEnvironmentId),
    }),
    Layer.mock(PeerMcpClient.PeerMcpClient)({
      call: (input) =>
        input.environmentId === linkedEnvironmentId
          ? Effect.succeed({ providers: [], sync: { ...SYNC_STATE, enabled: false } } as never)
          : Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "stopped answering",
              }),
            ),
    }),
    Layer.mock(PeerForwarding.PeerForwarding)({
      call: (_scope, tool, target, params) =>
        target === EnvironmentId.make("environment:laptop")
          ? Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "stopped answering",
              }),
            )
          : Effect.sync(() => {
              log.push(`forward:${tool.name}:${target}:${JSON.stringify(params)}`);
              return (
                tool.name === "iglo-code_provider_install"
                  ? { done: true }
                  : { providers: [], sync: { ...SYNC_STATE, enabled: false } }
              ) as never;
            }),
    }),
  );
  return Effect.gen(function* () {
    const toolkit = yield* ProviderToolkit;
    // Untyped by name so one helper calls every tool; the layer below provides its services.
    const handle = toolkit.handle as unknown as (
      name: string,
      params: unknown,
    ) => Effect.Effect<Stream.Stream<{ readonly result: unknown }, Error>, Error>;
    const call = (name: string, params: Record<string, unknown>) =>
      handle(name, params).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((parts) => parts.at(-1)?.result),
        Effect.orDie,
      );
    return yield* body(call, log);
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(ProviderHandlers.layer).pipe(
        Layer.provideMerge(layerDependencies),
      ),
    ),
  );
};

it.effect("lists providers with what is missing and the next step", () =>
  run(
    {
      providers: [
        provider({
          instanceId: antigravity,
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          setup: { canAuthenticate: true, canInstall: true },
        }),
        provider({
          instanceId: claude,
          status: "warning",
          auth: { status: "unauthenticated" },
          setup: { canAuthenticate: true, canInstall: false },
          versionAdvisory: {
            status: "behind_latest",
            currentVersion: "1.0.0",
            latestVersion: "1.1.0",
            updateCommand: "npm i -g @anthropic-ai/claude-code",
            canUpdate: true,
            checkedAt: null,
            message: null,
          },
        }),
      ],
    },
    (call) =>
      Effect.gen(function* () {
        expect(yield* call("iglo-code_provider_status", {})).toEqual({
          sync: SYNC_STATE,
          providers: [
            expect.objectContaining({
              instanceId: antigravity,
              installed: false,
              canInstall: true,
              next: "Not installed: iglo-code_provider_install with action install.",
            }),
            expect.objectContaining({
              instanceId: claude,
              auth: { status: "unauthenticated" },
              latestVersion: "1.1.0",
              canUpdate: true,
              next: "Signed out: iglo-code_provider_sign_in with action start.",
            }),
          ],
        });
        expect(yield* call("iglo-code_provider_status", { instanceId: "missing" })).toMatchObject({
          code: "invalid_request",
        });
      }),
  ),
);

it.effect("rechecks one provider by probing it and reloading its models", () =>
  run(
    {
      providers: [
        provider({ instanceId: antigravity, setup: { canAuthenticate: true, canInstall: true } }),
      ],
      installChanges: [installState({ installedVersion: "2.0.0", source: "managed" })],
    },
    (call, log) =>
      Effect.gen(function* () {
        const result = yield* call("iglo-code_provider_status", {
          instanceId: antigravity,
          recheck: true,
        });
        expect(result).toMatchObject({ install: { installedVersion: "2.0.0", source: "managed" } });
        expect(log).toEqual([
          "refreshInstance:antigravity",
          "refreshModels:antigravity",
          "refreshInstance:antigravity",
        ]);
      }),
  ),
);

it.effect("installs through the shared installation service and waits for the result", () =>
  run(
    {
      providers: [
        provider({ instanceId: antigravity, setup: { canAuthenticate: true, canInstall: true } }),
      ],
      installChanges: [
        installState({ operationId: "op-1", phase: "downloading", downloadedBytes: 10 }),
        installState({ operationId: "op-1", phase: "succeeded", installedVersion: "2.0.0" }),
      ],
    },
    (call, log) =>
      Effect.gen(function* () {
        expect(
          yield* call("iglo-code_provider_install", { instanceId: antigravity, action: "install" }),
        ).toMatchObject({
          done: true,
          install: { phase: "succeeded", installedVersion: "2.0.0" },
          provider: { instanceId: antigravity, installed: true },
        });
        expect(log[0]).toBe("install.start");
        expect(
          yield* call("iglo-code_provider_install", { instanceId: antigravity, action: "cancel" }),
        ).toMatchObject({ done: true, install: { phase: "cancelled" } });
        expect(log).toContain("install.cancel:op-1");
      }),
  ),
);

it.effect("updates an unmanaged CLI through provider maintenance and refuses to install it", () =>
  run(
    {
      providers: [
        provider({
          instanceId: claude,
          setup: { canAuthenticate: true, canInstall: false },
          versionAdvisory: {
            status: "behind_latest",
            currentVersion: "1.0.0",
            latestVersion: "1.1.0",
            updateCommand: null,
            canUpdate: true,
            checkedAt: null,
            message: null,
          },
        }),
      ],
    },
    (call, log) =>
      Effect.gen(function* () {
        expect(
          yield* call("iglo-code_provider_install", { instanceId: claude, action: "update" }),
        ).toMatchObject({ done: true, provider: { instanceId: claude } });
        expect(log).toEqual(["update:claude"]);
        expect(
          yield* call("iglo-code_provider_install", { instanceId: claude, action: "install" }),
        ).toMatchObject({ code: "invalid_request" });
      }),
  ),
);

it.effect("needs full access to change providers but not to read them", () =>
  run(
    {
      runtimeMode: "auto-accept-edits",
      providers: [
        provider({ instanceId: antigravity, setup: { canAuthenticate: true, canInstall: true } }),
      ],
    },
    (call, log) =>
      Effect.gen(function* () {
        expect(yield* call("iglo-code_provider_status", {})).toMatchObject({ providers: [{}] });
        expect(
          yield* call("iglo-code_provider_install", { instanceId: antigravity, action: "install" }),
        ).toMatchObject({ code: "capability_denied" });
        expect(
          yield* call("iglo-code_provider_sign_in", { instanceId: antigravity, action: "start" }),
        ).toMatchObject({ code: "capability_denied" });
        expect(log).not.toContain("install.start");
      }),
  ),
);

it.effect("starts a sign-in as this thread and returns the link and code for the user", () =>
  run(
    {
      providers: [provider({ instanceId: antigravity })],
      authChanges: [
        authState({
          phase: "waiting",
          flowId: "flow-1",
          interaction: {
            type: "deviceCode",
            id: "flow-1",
            url: "https://example.com/device",
            userCode: "ABCD-1234",
          },
        }),
      ],
    },
    (call, log) =>
      Effect.gen(function* () {
        expect(
          yield* call("iglo-code_provider_sign_in", {
            instanceId: antigravity,
            action: "start",
            methodId: "google",
          }),
        ).toMatchObject({
          phase: "waiting",
          url: "https://example.com/device",
          userCode: "ABCD-1234",
          needs: "open_url",
        });
        expect(log).toContain(`auth.start:google:mcp:thread:${threadId}`);
      }),
  ),
);

it.effect("passes back a code the user gives, but never a secret field", () =>
  Effect.gen(function* () {
    const waitingFor = (secret: boolean) =>
      authState({
        phase: "waiting",
        flowId: "flow-1",
        interaction: {
          type: "credentials",
          id: "flow-1",
          fields: [{ name: "code", label: "Code", secret }],
        },
      });
    yield* run(
      {
        providers: [provider({ instanceId: antigravity })],
        authChanges: [waitingFor(false)],
      },
      (call, log) =>
        Effect.gen(function* () {
          expect(
            yield* call("iglo-code_provider_sign_in", {
              instanceId: antigravity,
              action: "status",
              code: "4/abc",
            }),
          ).toMatchObject({ phase: "succeeded", provider: { instanceId: antigravity } });
          expect(log).toContain(
            `auth.respond:${JSON.stringify({ type: "credentials", values: { code: "4/abc" } })}`,
          );
        }),
    );
    yield* run(
      {
        providers: [provider({ instanceId: antigravity })],
        authChanges: [waitingFor(true)],
      },
      (call, log) =>
        Effect.gen(function* () {
          expect(
            yield* call("iglo-code_provider_sign_in", {
              instanceId: antigravity,
              action: "status",
              code: "sk-secret",
            }),
          ).toMatchObject({ code: "invalid_request" });
          expect(log.some((entry) => entry.startsWith("auth.respond"))).toBe(false);
        }),
    );
  }),
);

it.effect("completes a sign-in with the redirect address the user pastes", () =>
  run(
    {
      providers: [provider({ instanceId: antigravity })],
      authChanges: [
        authState({
          phase: "waiting",
          flowId: "flow-1",
          authorizationUrl: "https://accounts.example.com/o/oauth2",
        }),
      ],
    },
    (call, log) =>
      Effect.gen(function* () {
        expect(
          yield* call("iglo-code_provider_sign_in", {
            instanceId: antigravity,
            action: "status",
            callbackUrl: "http://localhost:1234/callback?code=x",
          }),
        ).toMatchObject({ phase: "succeeded" });
        expect(log).toContain("auth.complete:http://localhost:1234/callback?code=x");
      }),
  ),
);

it.effect("runs in a linked environment when given its environmentId", () =>
  run({ providers: [] }, (call, log) =>
    Effect.gen(function* () {
      yield* call("iglo-code_provider_status", {
        environmentId: linkedEnvironmentId,
        recheck: true,
      });
      expect(log).toEqual([
        `forward:iglo-code_provider_status:${linkedEnvironmentId}:${JSON.stringify({
          recheck: true,
          environmentId: linkedEnvironmentId,
        })}`,
      ]);
    }),
  ),
);

it.effect("returns Antigravity's Google link along with the code it asks for", () =>
  run(
    {
      providers: [provider({ instanceId: antigravity })],
      authChanges: [
        // What AntigravityAuth publishes for its default code login.
        authState({
          phase: "waiting",
          flowId: "flow-1",
          authorizationUrl: "https://accounts.google.com/o/oauth2/auth?client_id=x",
          message:
            "Open the Google sign-in link, then paste the code from the Antigravity page here.",
          interaction: {
            type: "credentials",
            id: "flow-1",
            fields: [{ name: "code", label: "Code from the Antigravity page", secret: false }],
          },
        }),
      ],
    },
    (call) =>
      Effect.gen(function* () {
        expect(
          yield* call("iglo-code_provider_sign_in", { instanceId: antigravity, action: "start" }),
        ).toMatchObject({
          phase: "waiting",
          url: "https://accounts.google.com/o/oauth2/auth?client_id=x",
          codeLabel: "Code from the Antigravity page",
          needs: "code",
        });
      }),
  ),
);

it.effect("ends a sign-in that only Settings can finish, so Settings can start one", () =>
  run(
    {
      providers: [provider({ instanceId: antigravity })],
      authChanges: [
        authState({
          phase: "waiting",
          flowId: "flow-1",
          interaction: { type: "terminal", id: "flow-1", output: "Press enter" },
        }),
      ],
    },
    (call, log) =>
      Effect.gen(function* () {
        expect(
          yield* call("iglo-code_provider_sign_in", { instanceId: antigravity, action: "start" }),
        ).toMatchObject({ needs: "settings" });
        expect(log).toContain("auth.cancel:flow-1");
      }),
  ),
);

it.effect("refuses to change the calling thread's own provider sign-in, and signs others out", () =>
  run({ providers: [provider({ instanceId: antigravity })] }, (call, log) =>
    Effect.gen(function* () {
      // The test thread runs on the "codex" instance.
      expect(
        yield* call("iglo-code_provider_sign_in", { instanceId: "codex", action: "start" }),
      ).toMatchObject({ code: "capability_denied" });
      expect(log.some((entry) => entry.startsWith("auth.start"))).toBe(false);
      expect(
        yield* call("iglo-code_provider_sign_in", { instanceId: antigravity, action: "sign_out" }),
      ).toMatchObject({ phase: "idle", message: "Signed out." });
      expect(log).toContain("auth.logout");
    }),
  ),
);

it.effect("reports a failed CLI update as a failure", () =>
  run(
    {
      providers: [
        provider({
          instanceId: claude,
          setup: { canAuthenticate: true, canInstall: false },
          versionAdvisory: {
            status: "behind_latest",
            currentVersion: "1.0.0",
            latestVersion: "1.1.0",
            updateCommand: null,
            canUpdate: true,
            checkedAt: null,
            message: null,
          },
        }),
      ],
      updateState: {
        status: "failed",
        startedAt: null,
        finishedAt: null,
        message: "npm exited with code 1.",
        output: null,
      },
    },
    (call) =>
      Effect.gen(function* () {
        expect(
          yield* call("iglo-code_provider_install", { instanceId: claude, action: "update" }),
        ).toMatchObject({ code: "orchestration_error", message: "npm exited with code 1." });
      }),
  ),
);

it.effect(
  "waiting on a finished install never starts another, and enabling saves the setting",
  () =>
    run(
      {
        providers: [
          provider({ instanceId: antigravity, setup: { canAuthenticate: true, canInstall: true } }),
        ],
        installChanges: [installState({ operationId: "op-2", phase: "succeeded" })],
      },
      (call, log) =>
        Effect.gen(function* () {
          expect(
            yield* call("iglo-code_provider_install", {
              instanceId: antigravity,
              action: "install",
              operationId: "op-1",
            }),
          ).toMatchObject({ done: true, message: "That install already ended." });
          expect(log).not.toContain("install.start");
          expect(
            yield* call("iglo-code_provider_install", {
              instanceId: antigravity,
              action: "enable",
            }),
          ).toMatchObject({ done: true, provider: { instanceId: antigravity } });
          expect(log).toContain("settings:antigravity:true");
        }),
    ),
);

it.effect("refuses provider changes from a read-only client", () =>
  run(
    {
      providers: [
        provider({ instanceId: antigravity, setup: { canAuthenticate: true, canInstall: true } }),
      ],
      client: { sessionId: "client-1", label: "Outside agent", access: "read-only" },
    },
    (call, log) =>
      Effect.gen(function* () {
        expect(
          yield* call("iglo-code_provider_install", { instanceId: antigravity, action: "install" }),
        ).toMatchObject({ code: "capability_denied" });
        expect(
          yield* call("iglo-code_provider_sign_in", { instanceId: antigravity, action: "start" }),
        ).toMatchObject({ code: "capability_denied" });
        expect(log).toEqual([]);
      }),
  ),
);

it.effect("forwards an install to a linked environment", () =>
  run({ providers: [] }, (call, log) =>
    Effect.gen(function* () {
      yield* call("iglo-code_provider_install", {
        environmentId: linkedEnvironmentId,
        instanceId: antigravity,
        action: "install",
      });
      expect(log).toEqual([
        `forward:iglo-code_provider_install:${linkedEnvironmentId}:${JSON.stringify({
          instanceId: antigravity,
          action: "install",
          environmentId: linkedEnvironmentId,
        })}`,
      ]);
    }),
  ),
);

it.effect("refuses an update that did not take effect", () =>
  run(
    {
      providers: [
        provider({
          instanceId: claude,
          setup: { canAuthenticate: true, canInstall: false },
          versionAdvisory: {
            status: "behind_latest",
            currentVersion: "1.0.0",
            latestVersion: "1.1.0",
            updateCommand: null,
            canUpdate: true,
            checkedAt: null,
            message: null,
          },
        }),
      ],
      updateState: {
        status: "unchanged",
        startedAt: null,
        finishedAt: null,
        message: "Claude did not start after the update.",
        output: null,
      },
    },
    (call) =>
      Effect.gen(function* () {
        expect(
          yield* call("iglo-code_provider_install", { instanceId: claude, action: "update" }),
        ).toMatchObject({
          code: "orchestration_error",
          message: "Claude did not start after the update.",
        });
      }),
  ),
);

it.effect("refuses sign-ins that would stop sessions for nothing", () =>
  run(
    {
      providers: [
        provider({ instanceId: antigravity, auth: { status: "authenticated", canLogout: false } }),
      ],
      authChanges: [
        authState({
          methods: [{ id: "terminal", name: "Terminal", description: null, type: "terminal" }],
        }),
      ],
    },
    (call, log) =>
      Effect.gen(function* () {
        // A thread sharing the caller's credential binding is the caller's own sign-in.
        expect(
          yield* call("iglo-code_provider_sign_in", { instanceId: "codex-work", action: "start" }),
        ).toMatchObject({ code: "capability_denied" });
        // A terminal-only sign-in cannot be driven here, so it never starts.
        expect(
          yield* call("iglo-code_provider_sign_in", { instanceId: antigravity, action: "start" }),
        ).toMatchObject({ code: "invalid_request" });
        // A provider that cannot sign out is not asked to.
        expect(
          yield* call("iglo-code_provider_sign_in", {
            instanceId: antigravity,
            action: "sign_out",
          }),
        ).toMatchObject({ code: "invalid_request" });
        expect(log.some((entry) => entry.startsWith("auth.start") || entry === "auth.logout")).toBe(
          false,
        );
      }),
  ),
);

it.effect("keeps a saved ID token and e-mail out of the sign-in link", () =>
  run(
    {
      providers: [provider({ instanceId: antigravity })],
      authChanges: [
        authState({
          phase: "waiting",
          flowId: "flow-1",
          interaction: {
            type: "browser",
            id: "flow-1",
            url: "https://auth.openai.com/oauth/authorize?client_id=x&id_token_hint=eyJ.secret&login_hint=user%40example.com",
            requiresConsent: false,
            acceptsCallback: true,
          },
        }),
      ],
    },
    (call) =>
      Effect.gen(function* () {
        expect(
          yield* call("iglo-code_provider_sign_in", { instanceId: antigravity, action: "start" }),
        ).toMatchObject({
          url: "https://auth.openai.com/oauth/authorize?client_id=x",
          acceptsCallback: true,
          needs: "open_url",
        });
      }),
  ),
);

it.effect(
  "enable leaves an already enabled provider alone, and disabling the caller's own is refused",
  () =>
    run(
      {
        providers: [
          provider({
            instanceId: ProviderInstanceId.make("codex"),
            driver: ProviderDriverKind.make("codex"),
          }),
        ],
      },
      (call, log) =>
        Effect.gen(function* () {
          // Codex is enabled by default; saving `enabled: true` would rebuild its running instance.
          expect(
            yield* call("iglo-code_provider_install", { instanceId: "codex", action: "enable" }),
          ).toMatchObject({
            done: true,
          });
          // The test thread runs on "codex".
          expect(
            yield* call("iglo-code_provider_install", { instanceId: "codex", action: "disable" }),
          ).toMatchObject({
            code: "capability_denied",
          });
          expect(log.some((entry) => entry.startsWith("settings:"))).toBe(false);
        }),
    ),
);

it.effect("asks for a method when the provider could pick a terminal sign-in", () =>
  run(
    {
      providers: [provider({ instanceId: antigravity })],
      authChanges: [
        authState({
          methods: [
            { id: "terminal", name: "Terminal", description: null, type: "terminal" },
            { id: "browser", name: "Browser", description: null, type: "agent" },
          ],
        }),
      ],
    },
    (call, log) =>
      Effect.gen(function* () {
        expect(
          yield* call("iglo-code_provider_sign_in", { instanceId: antigravity, action: "start" }),
        ).toMatchObject({
          code: "invalid_request",
          message: "Choose a sign-in method (methodId, or --method in the CLI): browser (Browser).",
        });
        expect(
          yield* call("iglo-code_provider_sign_in", {
            instanceId: antigravity,
            action: "start",
            methodId: "terminal",
          }),
        ).toMatchObject({ code: "invalid_request" });
        expect(log.some((entry) => entry.startsWith("auth.start"))).toBe(false);
      }),
  ),
);

it.effect(
  "enabling also turns on an older config.enabled flag, and reports a change not yet applied",
  () =>
    Effect.gen(function* () {
      const writes: Array<unknown> = [];
      yield* Effect.gen(function* () {
        const toolkit = yield* ProviderToolkit;
        const handle = toolkit.handle as unknown as (
          name: string,
          params: unknown,
        ) => Effect.Effect<Stream.Stream<{ readonly result: unknown }, Error>, Error>;
        const pending = yield* handle("iglo-code_provider_install", {
          instanceId: antigravity,
          action: "enable",
        }).pipe(
          Effect.flatMap(Stream.runCollect),
          Effect.map((parts) => parts.at(-1)?.result),
          Effect.orDie,
          Effect.forkChild,
        );
        yield* TestClock.adjust("11 seconds");
        expect(yield* Fiber.join(pending)).toMatchObject({
          done: true,
          message: "Saved. The provider has not picked up the change yet; check it again shortly.",
          provider: { enabled: false },
        });
        expect(writes).toEqual([
          { driver: "antigravity", config: { enabled: true, binaryPath: "" }, enabled: true },
        ]);
      }).pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProviderHandlers.layer).pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.succeed(McpInvocationContext.McpInvocationContext, {
                  environmentId,
                  requestNamespace: "provider:test",
                  thread: undefined,
                  client: { sessionId: "cli", label: "CLI", access: "full-access" },
                  capabilities: new Set(["orchestration" as const]),
                  issuedAt: 0,
                }),
                Layer.mock(ThreadManagement.ThreadManagementService)({}),
                Layer.mock(ProviderRegistry.ProviderRegistry)({
                  getProviders: Effect.succeed([
                    provider({ instanceId: antigravity, enabled: false }),
                  ]),
                  refreshInstance: () =>
                    Effect.succeed([provider({ instanceId: antigravity, enabled: false })]),
                }),
                // The instance never rebuilds within the wait.
                Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                  subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
                  getInstance: () => Effect.succeed({ enabled: false } as never),
                }),
                Layer.mock(ServerSettings.ServerSettingsService)({
                  getSettings: Effect.succeed({
                    ...DEFAULT_SERVER_SETTINGS,
                    providerInstances: {
                      [antigravity]: {
                        driver: ProviderDriverKind.make("antigravity"),
                        config: { enabled: false, binaryPath: "" },
                      },
                    },
                  }),
                  updateProviderInstance: (mutation) =>
                    Effect.sync(() => {
                      if (mutation.operation !== "upsert") return DEFAULT_SERVER_SETTINGS;
                      writes.push(mutation.instance);
                      return {
                        ...DEFAULT_SERVER_SETTINGS,
                        providerInstances: { [mutation.instanceId]: mutation.instance },
                      };
                    }),
                }),
                Layer.mock(ProviderInstallation.ProviderInstallation)({}),
                Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({}),
                Layer.mock(ProviderAuthService.ProviderAuthService)({}),
                Layer.mock(PeerForwarding.PeerForwarding)({}),
              ),
            ),
          ),
        ),
      );
    }),
);

it.effect("enable waits through a rebuild, while the instance is briefly missing", () =>
  Effect.gen(function* () {
    const pubsub = yield* PubSub.unbounded<void>();
    const written = yield* Deferred.make<void>();
    let live: { readonly enabled: boolean } | undefined = undefined;
    const listed = () =>
      live === undefined ? [] : [provider({ instanceId: antigravity, enabled: live.enabled })];
    yield* Effect.gen(function* () {
      const toolkit = yield* ProviderToolkit;
      const handle = toolkit.handle as unknown as (
        name: string,
        params: unknown,
      ) => Effect.Effect<Stream.Stream<{ readonly result: unknown }, Error>, Error>;
      const enabling = yield* handle("iglo-code_provider_install", {
        instanceId: antigravity,
        action: "enable",
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((parts) => parts.at(-1)?.result),
        Effect.orDie,
        Effect.forkChild,
      );
      // The write starts a rebuild: the instance is gone from the registry until it is back.
      yield* Deferred.await(written);
      live = { enabled: true };
      yield* PubSub.publish(pubsub, undefined);
      const result = yield* Fiber.join(enabling);
      expect(result).toMatchObject({ done: true, provider: { enabled: true } });
      expect(result).not.toHaveProperty("message");
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProviderHandlers.layer).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.succeed(McpInvocationContext.McpInvocationContext, {
                environmentId,
                requestNamespace: "provider:test",
                thread: undefined,
                client: { sessionId: "cli", label: "CLI", access: "full-access" },
                capabilities: new Set(["orchestration" as const]),
                issuedAt: 0,
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({}),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([
                  provider({ instanceId: antigravity, enabled: false }),
                ]),
                refreshInstance: () => Effect.sync(listed),
              }),
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                subscribeChanges: PubSub.subscribe(pubsub),
                getInstance: () => Effect.sync(() => live as never),
                listUnavailable: Effect.succeed([]),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
                updateProviderInstance: (mutation) =>
                  Deferred.succeed(written, undefined).pipe(
                    Effect.as({
                      ...DEFAULT_SERVER_SETTINGS,
                      providerInstances:
                        mutation.operation === "upsert"
                          ? { [mutation.instanceId]: mutation.instance }
                          : {},
                    }),
                  ),
              }),
              Layer.mock(ProviderInstallation.ProviderInstallation)({}),
              Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({}),
              Layer.mock(ProviderAuthService.ProviderAuthService)({}),
              Layer.mock(PeerForwarding.PeerForwarding)({}),
            ),
          ),
        ),
      ),
    );
  }),
);

it.effect("shows every linked environment's providers, and why one could not answer", () =>
  run(
    {
      providers: [provider({ instanceId: antigravity, auth: { status: "unauthenticated" } })],
      links: [
        {
          environmentId: linkedEnvironmentId,
          label: "Workhorse",
          urls: ["https://workhorse.example"],
          access: "full-access",
          status: "reachable",
        },
        {
          environmentId: EnvironmentId.make("environment:laptop"),
          label: "Laptop",
          urls: ["https://laptop.example"],
          access: "full-access",
          status: "unreachable",
        },
      ] as never,
    },
    (call) =>
      Effect.gen(function* () {
        expect(yield* call("iglo-code_provider_fleet", {})).toMatchObject({
          environments: [
            {
              environmentId,
              here: true,
              sync: SYNC_STATE,
              providers: [{ instanceId: antigravity, auth: { status: "unauthenticated" } }],
            },
            {
              environmentId: linkedEnvironmentId,
              label: "Workhorse",
              followed: true,
              sync: { enabled: false },
            },
            { label: "Laptop", error: "stopped answering", providers: [] },
          ],
        });
      }),
  ),
);

it.effect("a caller fenced by a lower-access link sees only this environment", () =>
  run(
    {
      providers: [provider({ instanceId: antigravity })],
      linkOrigin: { sessionId: "link-1", label: "Laptop", access: "auto-accept-edits" },
      links: [
        {
          environmentId: linkedEnvironmentId,
          label: "Workhorse",
          urls: ["https://workhorse.example"],
          access: "full-access",
          status: "reachable",
        },
      ] as never,
    },
    (call, log) =>
      Effect.gen(function* () {
        const result = (yield* call("iglo-code_provider_fleet", {})) as {
          readonly environments: ReadonlyArray<unknown>;
        };
        expect(result.environments).toHaveLength(1);
        expect(log.some((entry) => entry.startsWith("forward:"))).toBe(false);
      }),
  ),
);
