import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import * as McpBridge from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { providerCommand } from "./provider.ts";

vi.mock("../auth/EnvironmentAuth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/EnvironmentAuth.ts")>();
  return {
    ...actual,
    layerRuntime: Layer.mock(actual.EnvironmentAuth)({
      issueMcpClientSession: () =>
        Effect.map(DateTime.now, (expiresAt) => ({
          sessionId: AuthSessionId.make("test-session"),
          token: "synthetic-token",
          expiresAt,
        })),
      revokeSession: () => Effect.succeed(true),
    }),
  };
});

const summary = {
  instanceId: "antigravity",
  driver: "antigravity",
  enabled: true,
  installed: true,
  version: "2.0.0",
  status: "ready",
  auth: { status: "authenticated", email: "user@example.com" },
  canInstall: true,
  canSignIn: true,
  canUpdate: false,
};

const install = (phase: string) => ({
  driver: "antigravity",
  operationId: "op-1",
  phase,
  downloadedBytes: 50,
  totalBytes: 100,
  version: "2.0.0",
  installedVersion: phase === "succeeded" ? "2.0.0" : null,
  canRemove: true,
  message: null,
});

const runningServer = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-provider-cli-" });
  yield* persistServerRuntimeState({
    path: path.join(baseDir, "userdata", "server-runtime.json"),
    state: yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: 3_773,
    }),
  });
  return baseDir;
});

const cliLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: { IGLO_CODE_PORT: "3773" } })),
);

it.effect("install keeps waiting on the same install in a linked environment until it ends", () =>
  Effect.gen(function* () {
    const baseDir = yield* runningServer;
    const calls: Array<[string, Record<string, unknown>]> = [];
    const results = [
      { done: false, install: install("downloading") },
      { done: true, install: install("succeeded"), provider: summary },
    ];
    using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
      Effect.succeed({
        call: (tool, args) => {
          calls.push([tool, args]);
          return Effect.succeed({ structuredContent: results.shift() });
        },
      }),
    );
    yield* Command.runWith(providerCommand, { version: "0.0.0" })([
      "install",
      "antigravity",
      "--environment",
      "environment:workhorse",
      "--base-dir",
      baseDir,
    ]);
    assert.deepStrictEqual(calls, [
      [
        "iglo-code_provider_install",
        { environmentId: "environment:workhorse", instanceId: "antigravity", action: "install" },
      ],
      [
        "iglo-code_provider_install",
        {
          environmentId: "environment:workhorse",
          instanceId: "antigravity",
          action: "install",
          operationId: "op-1",
        },
      ],
    ]);
    assert.include(String((yield* TestConsole.errorLines).at(-1)), "downloading 50%");
    assert.include(
      String((yield* TestConsole.logLines).at(-1)),
      "antigravity  antigravity  ready  installed 2.0.0  signed in as user@example.com",
    );
  }).pipe(Effect.scoped, Effect.provide(cliLayer)),
);

it.effect("login prints the link and code, then waits for the user to finish", () =>
  Effect.gen(function* () {
    const baseDir = yield* runningServer;
    const calls: Array<Record<string, unknown>> = [];
    const waiting = {
      phase: "waiting",
      flowId: "flow-1",
      url: "https://example.com/device",
      userCode: "ABCD-1234",
      needs: "open_url",
      message: null,
    };
    const results = [
      waiting,
      waiting,
      {
        phase: "succeeded",
        flowId: "flow-1",
        message: "Signed in with Google.",
        provider: summary,
      },
    ];
    using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
      Effect.succeed({
        call: (_tool, args) => {
          calls.push(args);
          return Effect.succeed({ structuredContent: results.shift() });
        },
      }),
    );
    yield* Command.runWith(providerCommand, { version: "0.0.0" })([
      "login",
      "antigravity",
      "--base-dir",
      baseDir,
    ]);
    assert.deepStrictEqual(
      calls.map((args) => args.action),
      ["start", "status", "status"],
    );
    const lines = (yield* TestConsole.logLines).map(String);
    assert.includeMembers(lines, [
      "Open: https://example.com/device",
      "Code: ABCD-1234",
      "Signed in with Google.",
    ]);
    // The same step prints once, however many times the CLI asks.
    assert.lengthOf(
      lines.filter((line) => line.startsWith("Open:")),
      1,
    );
  }).pipe(Effect.scoped, Effect.provide(cliLayer)),
);

it.effect("check asks the server to recheck the provider", () =>
  Effect.gen(function* () {
    const baseDir = yield* runningServer;
    const calls: Array<[string, Record<string, unknown>]> = [];
    using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
      Effect.succeed({
        call: (tool, args) => {
          calls.push([tool, args]);
          return Effect.succeed({ structuredContent: { providers: [summary] } });
        },
      }),
    );
    yield* Command.runWith(providerCommand, { version: "0.0.0" })([
      "check",
      "antigravity",
      "--json",
      "--base-dir",
      baseDir,
    ]);
    assert.deepStrictEqual(calls, [
      ["iglo-code_provider_status", { instanceId: "antigravity", recheck: true }],
    ]);
    assert.deepStrictEqual(JSON.parse(String((yield* TestConsole.logLines).at(-1))), {
      providers: [summary],
    });
  }).pipe(Effect.scoped, Effect.provide(cliLayer)),
);

it.effect("install --json still fails when the install fails", () =>
  Effect.gen(function* () {
    const baseDir = yield* runningServer;
    using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
      Effect.succeed({
        call: () =>
          Effect.succeed({
            structuredContent: {
              done: true,
              install: install("failed"),
              message: "No space left.",
            },
          }),
      }),
    );
    const exit = yield* Command.runWith(providerCommand, { version: "0.0.0" })([
      "install",
      "antigravity",
      "--json",
      "--base-dir",
      baseDir,
    ]).pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(exit));
    assert.include(String((yield* TestConsole.logLines).at(-1)), '"phase":"failed"');
  }).pipe(Effect.scoped, Effect.provide(cliLayer)),
);

it.effect("a login that does not finish cancels its flow, so another client can sign in", () =>
  Effect.gen(function* () {
    const baseDir = yield* runningServer;
    const actions: Array<unknown> = [];
    const results = [
      // What the server answers after it ends a step only Settings can drive.
      { phase: "cancelled", flowId: null, needs: "settings", message: "Start it there." },
      { phase: "cancelled", flowId: null, message: null },
    ];
    using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
      Effect.succeed({
        call: (_tool, args) => {
          actions.push(args.action);
          return Effect.succeed({ structuredContent: results.shift() });
        },
      }),
    );
    const exit = yield* Command.runWith(providerCommand, { version: "0.0.0" })([
      "login",
      "antigravity",
      "--base-dir",
      baseDir,
    ]).pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(exit));
    assert.deepStrictEqual(actions, ["start", "cancel"]);
  }).pipe(Effect.scoped, Effect.provide(cliLayer)),
);

it.effect("fleet prints each environment's providers and sync problems", () =>
  Effect.gen(function* () {
    const baseDir = yield* runningServer;
    using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
      Effect.succeed({
        call: () =>
          Effect.succeed({
            structuredContent: {
              environments: [
                {
                  environmentId: "environment:here",
                  label: "This environment",
                  here: true,
                  sync: { enabled: true, localOnly: [], records: [], outcomes: [] },
                  providers: [summary],
                },
                {
                  environmentId: "environment:workhorse",
                  label: "Workhorse",
                  here: false,
                  sync: {
                    enabled: true,
                    localOnly: [],
                    records: [],
                    outcomes: [
                      {
                        driver: "antigravity",
                        changedAt: "2026-11-28T10:00:00.000Z",
                        result: "failed",
                        detail: "No build for this platform.",
                        attempts: 3,
                      },
                    ],
                  },
                  providers: [
                    { ...summary, installed: false, version: null, auth: { status: "unknown" } },
                  ],
                },
              ],
            },
          }),
      }),
    );
    yield* Command.runWith(providerCommand, { version: "0.0.0" })(["fleet", "--base-dir", baseDir]);
    const lines = (yield* TestConsole.logLines).map(String);
    assert.includeMembers(lines, [
      "This environment (environment:here)  provider sync on",
      "  antigravity  installed 2.0.0  signed in as user@example.com",
      "Workhorse (environment:workhorse)  provider sync on",
      "  antigravity  not installed  sign-in unchecked",
      "  sync antigravity: failed (2026-11-28T10:00:00.000Z): No build for this platform.",
    ]);
  }).pipe(Effect.scoped, Effect.provide(cliLayer)),
);

it.effect("sync turns provider sync off and keeps a provider local", () =>
  Effect.gen(function* () {
    const baseDir = yield* runningServer;
    const calls: Array<[string, Record<string, unknown>]> = [];
    using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
      Effect.succeed({
        call: (tool, args) => {
          calls.push([tool, args]);
          return Effect.succeed({
            structuredContent: { providerFleetSync: false, providerFleetSyncLocalOnly: ["codex"] },
          });
        },
      }),
    );
    yield* Command.runWith(providerCommand, { version: "0.0.0" })([
      "sync",
      "off",
      "--local-only",
      "codex",
      "--base-dir",
      baseDir,
    ]);
    assert.deepStrictEqual(calls, [
      [
        "iglo-code_environment_preferences_update",
        { providerFleetSync: false, providerFleetSyncLocalOnly: ["codex"] },
      ],
    ]);
    assert.includeMembers((yield* TestConsole.logLines).map(String), [
      "Provider sync: off",
      "Kept local: codex",
    ]);
  }).pipe(Effect.scoped, Effect.provide(cliLayer)),
);
