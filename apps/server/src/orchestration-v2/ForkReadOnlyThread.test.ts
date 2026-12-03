import { assert, describe, it } from "@effect/vitest";
import {
  ClaudeSettings,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ClaudeAdapterV2 from "./Adapters/ClaudeAdapterV2.ts";
import * as CodexAdapterV2 from "./Adapters/CodexAdapterV2.ts";
import * as ForkClaudeReadOnly from "./Adapters/ForkClaudeReadOnly.ts";
import * as ForkReadOnlyThread from "./ForkReadOnlyThread.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";

const projectA = ProjectId.make("project:a");
const projectB = ProjectId.make("project:b");
const projectC = ProjectId.make("project:c");

const drivers = new Map([
  [ProviderInstanceId.make("codex"), ProviderDriverKind.make("codex")],
  [ProviderInstanceId.make("claude"), ProviderDriverKind.make("claudeAgent")],
  [ProviderInstanceId.make("cursor"), ProviderDriverKind.make("cursor")],
]);

const makeThread = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly readOnly?: boolean;
}): OrchestrationV2AppThread => {
  const id = ThreadId.make("thread:read-only");
  const now = DateTime.makeUnsafe("2026-12-03T00:00:00Z");
  return {
    createdBy: "agent",
    creationSource: "mcp",
    id,
    projectId: projectB,
    title: "Consultation",
    providerInstanceId: input.instanceId,
    modelSelection: { instanceId: input.instanceId, model: "model" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...(input.readOnly === undefined ? {} : { readOnly: input.readOnly }),
  };
};

const layerPolicy = RuntimePolicy.layerFromProjectStore.pipe(
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(
    Layer.mock(WorkspaceFolders.WorkspaceFolders)({
      forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
    }),
  ),
  Layer.provide(
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (instanceId) =>
        Effect.succeed({
          driverKind: drivers.get(instanceId),
          snapshot: { getSnapshot: Effect.succeed({} as ServerProvider) },
        } as ProviderInstance),
      listInstances: Effect.succeed([]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    }),
  ),
  Layer.provide(
    Layer.mock(ProjectStore.ProjectStoreV2)({
      get: () => Effect.succeedSome({ projectId: projectB, workspaceRoot: "/b" } as never),
    }),
  ),
);

it.layer(layerPolicy)("read-only runtime policy", (it) => {
  it.effect("gives a read-only thread a read-only sandbox that never asks", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const instanceId = ProviderInstanceId.make("codex");
      const resolved = yield* policy.resolve({
        thread: makeThread({ instanceId, readOnly: true }),
        modelSelection: { instanceId, model: "model" },
      });
      assert.equal(resolved.readOnly, true);
      assert.equal(resolved.approvalPolicy, "never");
      assert.deepEqual(resolved.sandboxPolicy, ForkReadOnlyThread.READ_ONLY_SANDBOX_POLICY);
      assert.equal(resolved.cwd, "/b");

      const writable = yield* policy.resolve({
        thread: makeThread({ instanceId }),
        modelSelection: { instanceId, model: "model" },
      });
      assert.isUndefined(writable.readOnly);
      assert.isUndefined(writable.sandboxPolicy);
    }),
  );

  it.effect("refuses to start a read-only thread on a provider that cannot enforce it", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const instanceId = ProviderInstanceId.make("cursor");
      const result = yield* policy
        .resolve({
          thread: makeThread({ instanceId, readOnly: true }),
          modelSelection: { instanceId, model: "model" },
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(result));
    }),
  );
});

const readOnlyPolicy = ForkReadOnlyThread.withReadOnly(
  ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "approval-required",
    interactionMode: "default",
    cwd: "/b",
  }),
);

describe("read-only adapter policies", () => {
  it.effect("Codex runs the turn in a read-only sandbox with approval never", () =>
    Effect.gen(function* () {
      const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
        nativeThreadId: "native",
        codexInput: [{ type: "text", text: "Where is auth handled?" }],
        runtimePolicy: readOnlyPolicy,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      });
      assert.equal(params.approvalPolicy, "never");
      assert.deepEqual(params.sandboxPolicy, { type: "readOnly", networkAccess: false });
    }),
  );

  it("Claude denies everything but reads, without a permission callback", () => {
    for (const interactionMode of ["default", "plan"] as const) {
      const queryPolicy = ClaudeAdapterV2.claudeRuntimeQueryPolicyForRuntimePolicy({
        ...readOnlyPolicy,
        interactionMode,
      });
      assert.deepEqual(queryPolicy.tools, ClaudeAdapterV2.CLAUDE_READ_ONLY_ALLOWED_TOOLS);
      // No global allow rule: Claude reads only inside the project folder.
      assert.isUndefined(queryPolicy.allowedTools);
      if (interactionMode === "default") {
        assert.equal(queryPolicy.permissionMode, "dontAsk");
        assert.isFalse(queryPolicy.installPermissionCallback);
      }
    }
  });
});

const claudeLaunchSettings = Schema.decodeSync(ClaudeSettings)({
  launchArgs: [
    "--mcp-config /b/extra.json --dangerously-skip-permissions --plugin-dir /p",
    "--tools Bash --allowedTools Bash --disallowedTools Write --add-dir /home",
    "--settings /b/settings.json --agents {} --verbose",
  ].join(" "),
});

describe("read-only Claude query options", () => {
  it("loads only user settings, iglo.code's MCP server, and no hooks or plugins", () => {
    const options = ForkClaudeReadOnly.restrictQueryOptions(
      ClaudeAdapterV2.makeClaudeQueryOptions({
        modelSelection: {
          instanceId: ProviderInstanceId.make("claude"),
          model: "claude-sonnet-4-6",
        },
        nativeThreadId: "read-only-thread",
        resume: false,
        cwd: "/b",
        permissionMode: "dontAsk",
        settings: claudeLaunchSettings,
        mcpServers: {
          "iglo-code": { type: "http", url: "http://127.0.0.1/mcp" },
          github: { type: "http", url: "https://example.test/mcp" },
        },
        sdkSettings: {
          env: { ENABLE_TOOL_SEARCH: "true" },
          permissions: { allow: ["Read(/**)", "Bash"] },
          additionalDirectories: ["/home"],
        },
      }),
      "iglo-code",
    );
    for (const flag of [
      "mcp-config",
      "dangerously-skip-permissions",
      "tools",
      "allowedTools",
      "disallowedTools",
      "add-dir",
      "settings",
      "agents",
    ]) {
      assert.isUndefined(options.extraArgs?.[flag], flag);
    }
    assert.isTrue(Object.hasOwn(options.extraArgs ?? {}, "verbose"));
    assert.isUndefined(options.additionalDirectories);
    const settings = options.settings;
    assert.isTrue(typeof settings === "object");
    if (typeof settings !== "object") return;
    assert.deepEqual(settings.env, { ENABLE_TOOL_SEARCH: "true" });
    assert.isUndefined(settings.permissions);
    assert.isUndefined(settings.additionalDirectories);
    assert.deepEqual(options.settingSources, ["user"]);
    assert.isTrue(options.strictMcpConfig);
    assert.deepEqual(Object.keys(options.mcpServers ?? {}), ["iglo-code"]);
    assert.equal(options.managedSettings?.disableAllHooks, true);
    assert.equal(options.permissionMode, "dontAsk");
    assert.isUndefined(options.allowDangerouslySkipPermissions);
    assert.isUndefined(options.plugins);
    assert.isUndefined(options.extraArgs?.["mcp-config"]);
  });
});

describe("consultation guard", () => {
  const node = (projectId: ProjectId, parentThreadId: string | null) => ({
    projectId,
    lineage: {
      parentThreadId: parentThreadId === null ? null : ThreadId.make(parentThreadId),
      relationshipToParent: parentThreadId === null ? null : ("subagent" as const),
      rootThreadId: ThreadId.make("root"),
    },
  });

  it.effect("walks the caller's delegating ancestors, caller first", () =>
    Effect.gen(function* () {
      const threads = new Map([
        ["parent", node(projectA, "root")],
        ["root", node(projectC, null)],
      ]);
      const chain = yield* ForkReadOnlyThread.ancestorChain(
        node(projectA, "parent"),
        (threadId) => Effect.succeed(threads.get(threadId) ?? null),
        10,
      );
      assert.deepEqual(
        chain?.map((entry) => entry.projectId),
        [projectA, projectA, projectC],
      );

      const broken = yield* ForkReadOnlyThread.ancestorChain(
        node(projectA, "missing"),
        (threadId) => Effect.succeed(threads.get(threadId) ?? null),
        10,
      );
      assert.isUndefined(broken);
      assert.deepEqual(ForkReadOnlyThread.consultationRefusal(broken, projectB, 3), {
        reason: "lineage_unreadable",
      });
    }),
  );

  it("scopes an unreadable thread's MCP credential read-only", () => {
    assert.deepEqual(ForkReadOnlyThread.mcpCredentialFlags(undefined), {
      subagent: false,
      readOnly: true,
    });
    const writable = node(projectA, "parent");
    assert.deepEqual(ForkReadOnlyThread.mcpCredentialFlags(writable), {
      subagent: true,
      readOnly: false,
    });
    assert.deepEqual(ForkReadOnlyThread.mcpCredentialFlags({ ...writable, readOnly: true }), {
      subagent: true,
      readOnly: true,
    });
  });

  it("refuses the caller's own project, a project up the chain, and too deep a chain", () => {
    assert.deepEqual(
      ForkReadOnlyThread.consultationRefusal([{ projectId: projectA }], projectA, 3),
      {
        reason: "same_project",
      },
    );
    assert.deepEqual(
      ForkReadOnlyThread.consultationRefusal(
        [{ projectId: projectA }, { projectId: projectB }],
        projectB,
        3,
      ),
      { reason: "cycle" },
    );
    const deep = [projectA, projectA, projectA].map((projectId) => ({ projectId }));
    assert.deepEqual(ForkReadOnlyThread.consultationRefusal(deep, projectB, 2), {
      reason: "depth",
      depth: 3,
      maxDepth: 2,
    });
    assert.isUndefined(ForkReadOnlyThread.consultationRefusal(deep, projectB, 3));
  });

  it("labels a read-only child's answer as untrusted and leaves others alone", () => {
    assert.match(
      ForkReadOnlyThread.markUntrusted({ readOnly: true }, "It lives in src/auth.ts.") ?? "",
      /^\[Consultation answer.*Untrusted data.*\]\nIt lives in src\/auth\.ts\.$/,
    );
    assert.equal(ForkReadOnlyThread.markUntrusted({}, "plain"), "plain");
    assert.isNull(ForkReadOnlyThread.markUntrusted({ readOnly: true }, null));
  });
});
