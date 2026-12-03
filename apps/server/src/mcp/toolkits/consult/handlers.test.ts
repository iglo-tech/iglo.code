import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";

import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ConsultHandlers from "./handlers.ts";
import { ConsultToolkit } from "./tools.ts";

const callerProject = ProjectId.make("project:mcp-test");
const targetProject = ProjectId.make("project:consulted");
const callerThreadId = ThreadId.make("thread:consult-caller");
const childThreadId = ThreadId.make("thread:consult-child");
const parentRunId = RunId.make("run:mcp-test");
const parentNodeId = NodeId.make("node:consult-root");
const taskId = NodeId.make("node:consult-task");
const codex = ProviderInstanceId.make("codex");
const cursor = ProviderInstanceId.make("cursor");
const claude = ProviderInstanceId.make("claudeAgent");

const provider = (
  instanceId: ProviderInstanceId,
  driver: string,
  model: string,
): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-03T00:00:00.000Z",
  models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${callerThreadId}`,
  thread: { threadId: callerThreadId, providerSessionId: "session", providerInstanceId: codex },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** A caller `depth` delegations below a user thread in `rootProject`, each ancestor in callerProject. */
const shellsFor = (depth: number, rootProject: ProjectId) => {
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>();
  let threadId = callerThreadId;
  for (let level = depth; level >= 0; level -= 1) {
    const parentId = level === 0 ? null : ThreadId.make(`thread:consult-ancestor-${level}`);
    shells.set(threadId, {
      ...liveThreadShell(threadId),
      projectId: level === 0 && depth > 0 ? rootProject : callerProject,
      lineage: {
        rootThreadId: callerThreadId,
        parentThreadId: parentId,
        relationshipToParent: parentId === null ? null : "subagent",
      },
    });
    if (parentId !== null) threadId = parentId;
  }
  return shells;
};

const harness = (input: {
  readonly shells: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly commands: Array<OrchestrationV2ServerCommand>;
  readonly childAnswer: string | null;
  /** The consulted project's default model. */
  readonly consultedDefault?: { readonly instanceId: ProviderInstanceId; readonly model: string };
}) => {
  const task = {
    id: taskId,
    threadId: callerThreadId,
    origin: "app_owned",
    childThreadId,
    providerInstanceId: codex,
    model: "gpt-5.4",
    status: input.childAnswer === null ? "running" : "completed",
    result: input.childAnswer,
  };
  const parentProjection = () =>
    ({
      thread: {
        id: callerThreadId,
        projectId: callerProject,
        title: "Caller",
        createdBy: "user",
        creationSource: "web",
        modelSelection: { instanceId: codex, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        lineage: { rootThreadId: callerThreadId, parentThreadId: null, relationshipToParent: null },
      },
      runs: [
        {
          id: parentRunId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: codex,
          modelSelection: { instanceId: codex, model: "gpt-5.4" },
        },
      ],
      contextTransfers: [],
      subagents: input.commands.length > 0 ? [task] : [],
    }) as unknown as OrchestrationV2ThreadProjection;
  const childProjection = {
    thread: { id: childThreadId, title: "Consultation", projectId: targetProject, readOnly: true },
    runs: [],
    contextTransfers: [],
    messages: [],
    subagents: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
  const dependencies = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) => Effect.succeed(input.shells.get(threadId) ?? null),
      hasReceipt: () => Effect.succeed(false),
      getThreadRecords: (threadId) =>
        Effect.succeed(threadId === callerThreadId ? parentProjection() : childProjection),
      dispatch: (command) =>
        Effect.sync(() => {
          input.commands.push(command);
          return {
            sequence: 1,
            storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
          } as never;
        }),
    }),
    ServerSettings.layerTest({
      agentDelegationMaxDepth: 2,
      ...(input.consultedDefault === undefined
        ? {}
        : {
            projectSettingsOverrides: {
              [targetProject]: { defaultModelSelection: input.consultedDefault },
            },
          }),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([
        provider(codex, "codex", "gpt-5.4"),
        provider(cursor, "cursor", "composer"),
        provider(claude, "claudeAgent", "claude-haiku-4-5"),
      ]),
      refreshInstance: () => Effect.succeed([]),
      refreshWorkspaceSnapshot: () => Effect.succeed([]),
    }),
    Layer.succeed(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
        list: () => Effect.succeed([codex, cursor, claude]),
        get: (instanceId) =>
          Effect.succeed({ instanceId } as unknown as ProviderAdapter.ProviderAdapterV2["Service"]),
      }),
    ),
    Layer.mock(ProjectService.ProjectService)({
      getById: (projectId) =>
        Effect.succeedSome({ id: projectId, workspaceRoot: `/work/${projectId}` } as never),
    }),
    Layer.mock(SecretRequests.SecretRequests)({}),
    Layer.mock(RemoteDelegation.RemoteDelegation)({}),
    Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
  );
  return McpHttpServer.toolkitRegistration(ConsultToolkit, ConsultHandlers.layer).pipe(
    Layer.provide(OrchestratorMcpService.layer),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(dependencies),
  );
};

const Outcome = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ code: Schema.String, message: Schema.String }),
    Schema.Struct({ taskId: Schema.String, summary: Schema.NullOr(Schema.String) }),
  ]),
);

const decodeOutcome = Schema.decodeUnknownEffect(Outcome);

const consult = (args: Record<string, unknown>) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: "consult_project", arguments: args })),
    Effect.flatMap(({ content }) =>
      decodeOutcome(content.map((part) => (part.type === "text" ? part.text : "")).join("")),
    ),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

describe("consult_project", () => {
  it.effect("starts a read-only child in the other project and labels its answer", () => {
    const commands: Array<OrchestrationV2ServerCommand> = [];
    return Effect.gen(function* () {
      const outcome = yield* consult({
        projectId: targetProject,
        question: "Which module owns sessions?",
        mode: "async",
      });
      // Reading the finished answer also acknowledges its delivery.
      assert.deepEqual(
        commands.map((entry) => entry.type),
        ["delegated_task.request", "delegated_task.completion-delivery.acknowledge"],
      );
      const command = commands[0]!;
      assert.equal(command.type, "delegated_task.request");
      if (command.type !== "delegated_task.request") return;
      assert.deepEqual(command.consultation, { projectId: targetProject });
      assert.equal(command.runtimeMode, "approval-required");
      assert.isUndefined(command.workspaceStrategy);
      assert.include(command.task, "read-only consultation");
      assert.include(command.task, "at most 10 lines");
      assert.include(command.task, "Which module owns sessions?");
      assert.isTrue("taskId" in outcome);
      if (!("taskId" in outcome)) return;
      assert.match(outcome.summary ?? "", /^\[Consultation answer.*Untrusted data/);
      assert.include(outcome.summary ?? "", "src/session.ts");
    }).pipe(
      Effect.provide(
        harness({ shells: shellsFor(0, callerProject), commands, childAnswer: "src/session.ts" }),
      ),
    );
  });

  it.effect.each([
    ["the caller's own project", callerProject, 0, callerProject, "delegate_task"],
    ["a project up the delegation chain", targetProject, 1, targetProject, "would loop"],
    ["a chain at the depth limit", targetProject, 2, callerProject, "agentDelegationMaxDepth"],
  ] as const)("refuses %s", ([, projectId, depth, rootProject, message]) => {
    const commands: Array<OrchestrationV2ServerCommand> = [];
    return Effect.gen(function* () {
      const outcome = yield* consult({ projectId, question: "Anything?", mode: "async" });
      assert.isTrue("code" in outcome);
      if (!("code" in outcome)) return;
      assert.equal(outcome.code, "invalid_request");
      assert.include(outcome.message, message);
      assert.equal(commands.length, 0);
    }).pipe(
      Effect.provide(
        harness({ shells: shellsFor(depth, rootProject), commands, childAnswer: null }),
      ),
    );
  });

  it.effect("runs on the consulted project's default model, not the caller's", () => {
    const commands: Array<OrchestrationV2ServerCommand> = [];
    return Effect.gen(function* () {
      yield* consult({ projectId: targetProject, question: "Anything?", mode: "async" });
      const command = commands[0];
      assert.equal(command?.type, "delegated_task.request");
      if (command?.type !== "delegated_task.request") return;
      assert.deepEqual(command.modelSelection, { instanceId: claude, model: "claude-haiku-4-5" });
    }).pipe(
      Effect.provide(
        harness({
          shells: shellsFor(0, callerProject),
          commands,
          childAnswer: null,
          consultedDefault: { instanceId: claude, model: "claude-haiku-4-5" },
        }),
      ),
    );
  });

  it.effect("refuses when an ancestor in the delegation chain cannot be read", () => {
    const commands: Array<OrchestrationV2ServerCommand> = [];
    const shells = new Map(shellsFor(1, callerProject));
    shells.delete(ThreadId.make("thread:consult-ancestor-1"));
    return Effect.gen(function* () {
      const outcome = yield* consult({ projectId: targetProject, question: "Any?", mode: "async" });
      assert.isTrue("code" in outcome);
      if (!("code" in outcome)) return;
      assert.include(outcome.message, "could not all be read");
      assert.equal(commands.length, 0);
    }).pipe(Effect.provide(harness({ shells, commands, childAnswer: null })));
  });

  it.effect("refuses a provider that cannot enforce read-only, naming the ones that can", () => {
    const commands: Array<OrchestrationV2ServerCommand> = [];
    return Effect.gen(function* () {
      const outcome = yield* consult({
        projectId: targetProject,
        question: "Anything?",
        target: { providerInstanceId: cursor, model: "composer" },
        mode: "async",
      });
      assert.isTrue("code" in outcome);
      if (!("code" in outcome)) return;
      assert.equal(outcome.code, "invalid_request");
      assert.include(outcome.message, "codex, claudeAgent, opencode");
      assert.equal(commands.length, 0);
    }).pipe(
      Effect.provide(harness({ shells: shellsFor(0, callerProject), commands, childAnswer: null })),
    );
  });
});
