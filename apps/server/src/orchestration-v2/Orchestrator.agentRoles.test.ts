import { assert, it } from "@effect/vitest";
import {
  AgentRolesError,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import * as AgentRoles from "../agentRoles/AgentRoles.ts";
import type { ParsedAgentRole } from "../agentRoles/agentRoleFile.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ForkAgentRoleRuntimePolicy from "./ForkAgentRoleRuntimePolicy.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for role bindings"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const allowedProject = ProjectId.make("project:roles-allowed");
const otherProject = ProjectId.make("project:roles-other");
const parsedRole = (name: string): ParsedAgentRole => ({
  summary: {
    name,
    description: "Reviews pull requests.",
    scope: ["project:roles-allowed"],
    allowed: [],
    consults: [],
    schedule: null,
    registry: `/roles/${name}.registry.md`,
    file: `/roles/${name}.md`,
  },
  body: "Review.\n\n## Closing a round\n\nStop.",
  roundClosingHeading: "Closing a round",
});
// Two roles: "reviewer" covers one project, "unknown" never loads.
const layerRoles = Layer.succeed(AgentRoles.AgentRoles)({
  list: Effect.die("not used"),
  checkBinding: ({ roleName, projectId }) =>
    roleName === "reviewer" && projectId === allowedProject
      ? Effect.succeed(parsedRole(roleName))
      : Effect.fail(
          new AgentRolesError({
            message: roleName === "reviewer" ? "outside reviewer scope" : `No role "${roleName}".`,
          }),
        ),
  instructionsFor: ({ roleName }) =>
    roleName === "reviewer"
      ? Effect.succeed('<agent_role name="reviewer">REVIEWER</agent_role>')
      : Effect.fail(new AgentRolesError({ message: `No role "${roleName}".` })),
});

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "agent-roles" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ).pipe(Layer.provide(layerRoles)),
);

const createThread = (threadId: ThreadId, projectId: ProjectId, agentRole?: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId,
      title: "Roles",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      ...(agentRole === undefined ? {} : { agentRole }),
    });
  });

it.effect("binds a role at creation only when it loads and its scope covers the project", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const bound = ThreadId.make("thread:roles-bound");
    yield* createThread(bound, allowedProject, "reviewer");
    assert.strictEqual(
      (yield* projections.getThreadProjection(bound)).thread.agentRole,
      "reviewer",
    );

    const outside = yield* createThread(
      ThreadId.make("thread:roles-outside"),
      otherProject,
      "reviewer",
    ).pipe(Effect.result);
    assert.isTrue(Result.isFailure(outside));
    assert.strictEqual(
      userFacingDispatchErrorMessage(Result.isFailure(outside) ? outside.failure : undefined),
      "outside reviewer scope",
    );

    const missing = yield* createThread(
      ThreadId.make("thread:roles-missing"),
      allowedProject,
      "unknown",
    ).pipe(Effect.result);
    assert.isTrue(Result.isFailure(missing));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a role change waits for the thread's work, replaces its session, and clears", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:roles-change");
    const sessionId = ProviderSessionId.make("session:roles-change");
    const now = yield* DateTime.now;
    yield* createThread(threadId, allowedProject);
    yield* projections.apply({
      id: EventId.make("session:roles-change"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: sessionId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/repo",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    const request = (status: "pending" | "resolved") =>
      projections.apply({
        id: EventId.make(`request:roles-change:${status}`),
        type: "runtime-request.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("roles-change"),
          nodeId: NodeId.make("node:roles-change"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status,
          responseCapability: {
            type: "live",
            providerSessionId: sessionId,
            supportsFeedback: false,
          },
          createdAt: now,
          resolvedAt: status === "resolved" ? now : null,
        },
      });
    const setRole = (commandId: CommandId, agentRole: string | null) =>
      orchestrator.dispatch({ type: "thread.metadata.update", commandId, threadId, agentRole });

    yield* request("pending");
    const busy = CommandId.make("roles-change:busy");
    assert.isTrue(Result.isFailure(yield* setRole(busy, "reviewer").pipe(Effect.result)));
    assert.deepEqual(yield* outbox.listByCommandId(busy), []);
    yield* request("resolved");

    const refused = CommandId.make("roles-change:refused");
    assert.isTrue(Result.isFailure(yield* setRole(refused, "unknown").pipe(Effect.result)));
    assert.isNull((yield* projections.getThreadProjection(threadId)).thread.agentRole ?? null);

    const changed = CommandId.make("roles-change:changed");
    yield* setRole(changed, "reviewer");
    const thread = (yield* projections.getThreadProjection(threadId)).thread;
    assert.strictEqual(thread.agentRole, "reviewer");
    // Without earlier runs there is no history to drop.
    assert.isNull(thread.agentRoleChangedAt ?? null);
    assert.deepEqual(
      (yield* outbox.listByCommandId(changed)).map((effect) => effect.request),
      [{ type: "provider-session.detach", providerSessionId: sessionId, detail: "Role changed." }],
    );

    const unchanged = CommandId.make("roles-change:unchanged");
    yield* setRole(unchanged, "reviewer");
    assert.deepEqual(yield* outbox.listByCommandId(unchanged), []);

    yield* setRole(CommandId.make("roles-change:cleared"), null);
    assert.isNull((yield* projections.getThreadProjection(threadId)).thread.agentRole);
  }).pipe(Effect.provide(layerTest)),
);

const consult = (parentThreadId: ThreadId, projectId: ProjectId, agentRole?: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
    const task = `consult ${projectId} as ${agentRole ?? "no role"}`;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`delegate:${task}`),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task,
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
      consultation: { projectId },
      ...(agentRole === undefined ? {} : { agentRole }),
    });
    const projection = yield* orchestrator.getThreadProjection(parentThreadId);
    const childThreadId = projection.subagents.find(
      (candidate) => candidate.prompt === task,
    )!.childThreadId!;
    return (yield* orchestrator.getThreadProjection(childThreadId)).thread;
  });

it.effect(
  "a consultation child carries a role only when its scope covers the consulted project",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parentThreadId = ThreadId.make("thread:roles-consult-parent");
      yield* createThread(parentThreadId, allowedProject, "reviewer");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("roles-consult:start"),
        threadId: parentThreadId,
        messageId: MessageId.make("roles-consult:start"),
        text: "Ask around",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });

      const inherited = yield* consult(parentThreadId, otherProject);
      assert.isTrue(inherited.readOnly);
      assert.isNull(inherited.agentRole ?? null);

      const outside = yield* consult(parentThreadId, otherProject, "reviewer").pipe(Effect.result);
      assert.isTrue(Result.isFailure(outside));
      assert.strictEqual(
        userFacingDispatchErrorMessage(Result.isFailure(outside) ? outside.failure : undefined),
        "outside reviewer scope",
      );

      const covered = yield* consult(parentThreadId, allowedProject, "reviewer");
      assert.strictEqual(covered.agentRole, "reviewer");
    }).pipe(Effect.provide(layerTest)),
);

const finishedRun = (threadId: ThreadId, name: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`dispatch:${name}`),
      threadId,
      messageId: MessageId.make(`message:${name}`),
      text: "Work on it",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    const run = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make(`interrupt:${name}`),
      threadId,
      runId: run.id,
    });
    yield* TestClock.adjust("1 second");
    return (yield* projections.getThreadProjection(threadId)).runs.find(
      (candidate) => candidate.id === run.id,
    )!;
  });

it.effect(
  "the first run after a role change starts fresh, and an idle compaction does not count",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:roles-fresh");
      yield* createThread(threadId, allowedProject);
      assert.isUndefined((yield* finishedRun(threadId, "before")).freshContext);

      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("roles-fresh:set"),
        threadId,
        agentRole: "reviewer",
      });
      assert.isNotNull(
        (yield* projections.getThreadProjection(threadId)).thread.agentRoleChangedAt,
      );
      yield* TestClock.adjust("1 second");

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("roles-fresh:idle-compact"),
        threadId,
        messageId: MessageId.make("roles-fresh:idle-compact"),
        text: "/compact",
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        idleCompaction: "beforeCacheExpires",
        dispatchMode: { type: "defer_start" },
      });
      const compaction = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
      assert.isUndefined(compaction.freshContext);
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("roles-fresh:idle-compact:stop"),
        threadId,
        runId: compaction.id,
      });
      yield* TestClock.adjust("1 second");

      assert.isTrue((yield* finishedRun(threadId, "after")).freshContext);
      assert.isUndefined((yield* finishedRun(threadId, "later")).freshContext);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a turn fails with the reason when its bound role no longer loads", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:roles-resolve");
    yield* createThread(threadId, allowedProject, "reviewer");
    const thread = (yield* projections.getThreadProjection(threadId)).thread;
    const base = Layer.succeed(RuntimePolicyV2)({
      resolve: () =>
        Effect.succeed({ runtimeMode: "full-access", interactionMode: "default", cwd: "/repo" }),
    });
    const resolve = (agentRole: string | null) =>
      Effect.gen(function* () {
        const policy = yield* RuntimePolicyV2;
        return yield* policy.resolve({ thread: { ...thread, agentRole }, modelSelection });
      }).pipe(
        Effect.provide(
          ForkAgentRoleRuntimePolicy.layer.pipe(Layer.provide(Layer.merge(base, layerRoles))),
        ),
      );

    assert.strictEqual(
      (yield* resolve("reviewer")).agentRoleInstructions,
      '<agent_role name="reviewer">REVIEWER</agent_role>',
    );
    assert.isUndefined((yield* resolve(null)).agentRoleInstructions);
    const failed = yield* resolve("deleted").pipe(Effect.result);
    assert.isTrue(Result.isFailure(failed));
    if (Result.isFailure(failed)) assert.include(failed.failure.message, 'No role "deleted".');
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a bot keeps its brief, shows as a bot in the shell, and carries its instructions", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const botId = ThreadId.make("thread:bot");
    const launchedId = ThreadId.make("thread:bot-launched");
    const create = (threadId: ThreadId, extra: object) =>
      orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId: allowedProject,
        title: "Bot",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
        ...extra,
      });
    yield* create(botId, { bot: { brief: "Triage my inbox." }, agentRole: "reviewer" });
    yield* create(launchedId, { launchedByThreadId: botId });
    yield* createThread(ThreadId.make("thread:not-bot"), allowedProject);

    const bot = (yield* projections.getThreadProjection(botId)).thread;
    assert.deepStrictEqual(bot.bot, { brief: "Triage my inbox." });
    const shells = (yield* projections.getShellSnapshot()).threads;
    const shell = (id: string) => shells.find((thread) => thread.id === id);
    assert.isTrue(shell("thread:bot")?.isBot);
    assert.isUndefined(shell("thread:not-bot")?.isBot);
    assert.strictEqual(shell("thread:bot-launched")?.launchedByThreadId, botId);
    assert.isUndefined((yield* projections.getThreadShell(botId))?.launchedByThreadId);

    const base = Layer.succeed(RuntimePolicyV2)({
      resolve: () =>
        Effect.succeed({ runtimeMode: "full-access", interactionMode: "default", cwd: "/repo" }),
    });
    const resolve = (thread: typeof bot) =>
      Effect.gen(function* () {
        const policy = yield* RuntimePolicyV2;
        return yield* policy.resolve({ thread, modelSelection });
      }).pipe(
        Effect.provide(
          ForkAgentRoleRuntimePolicy.layer.pipe(Layer.provide(Layer.merge(base, layerRoles))),
        ),
      );
    const withRole = (yield* resolve(bot)).agentRoleInstructions ?? "";
    assert.isTrue(
      withRole.startsWith('<agent_role name="reviewer">REVIEWER</agent_role>\n\n<bot>'),
    );
    assert.include(withRole, "<bot_brief>\nTriage my inbox.\n</bot_brief>");
    assert.include(withRole, "iglo-code_thread_launch");
    const roleless = (yield* resolve({ ...bot, agentRole: null })).agentRoleInstructions ?? "";
    assert.isTrue(roleless.startsWith("<bot>"));
    const { bot: _bot, ...plain } = bot;
    assert.isUndefined((yield* resolve({ ...plain, agentRole: null })).agentRoleInstructions);
  }).pipe(Effect.provide(layerTest)),
);
