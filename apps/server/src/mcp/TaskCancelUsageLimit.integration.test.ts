import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as UsageLimitRecoveryWorker from "../orchestration-v2/UsageLimitRecoveryWorker.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };

type StartedTurn = {
  readonly turn: ProviderAdapter.ProviderAdapterTurnInput;
  readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>;
};

const makeAdapter = (
  cwd: string,
  turns: Array<StartedTurn>,
  interrupt: () => Effect.Effect<void>,
) => {
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: modelSelection.model,
            capabilities: ClaudeProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              turns.push({ turn, events });
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              });
            }),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.suspend(interrupt),
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  return adapter;
};

const makeLayer = (
  adapter: ProviderAdapter.ProviderAdapter["Service"],
  sweeps: Map<string, Effect.Effect<void>>,
) => {
  const layerAdapters = ProviderAdapterRegistry.layerSingle(adapter);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "task-cancel-usage-limit" },
    layerAdapters,
    {
      runEffectWorker: false,
      autoResumeLimitedThreads: true,
    },
  );
  const layerOrchestration = Layer.merge(
    layerOrchestrator,
    ThreadManagementService.layer.pipe(
      Layer.provide(layerOrchestrator),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    ),
  );
  const layerRecovery = UsageLimitRecoveryWorker.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Scheduler.Scheduler, {
          register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
            Effect.gen(function* () {
              const context = yield* Effect.context<R>();
              sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
            }),
        }),
        ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        ServerSettings.layerTest({ autoResumeLimitedThreads: true }),
      ),
    ),
  );
  const layerTest = Layer.merge(
    OrchestratorMcpService.layer.pipe(
      Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-task-cancel-limit-" })),
    ),
    layerRecovery,
  ).pipe(
    Layer.provideMerge(layerOrchestration),
    Layer.provide(
      Layer.mergeAll(
        layerAdapters,
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        SqlitePersistence.layerMemory,
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        ServerSettings.layerTest(),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );
  return layerTest;
};

// A delegated child that fails on a usage limit is armed to continue at the reset.
// Once its parent cancels the task, nothing is waiting for that continuation.
// Turning its auto-resume off instead leaves the task failed, and the parent hears so.
it.effect.each([
  { cancel: "after its limit", cancelStatus: "failed", resumed: false, disarm: null },
  { cancel: "as its limit lands", cancelStatus: "cancel_requested", resumed: false, disarm: null },
  { cancel: "never", cancelStatus: null, resumed: true, disarm: null },
  { cancel: "never", cancelStatus: null, resumed: false, disarm: "auto-resume off" },
  { cancel: "never", cancelStatus: null, resumed: false, disarm: "provider switched" },
  { cancel: "never", cancelStatus: null, resumed: false, disarm: "archive" },
  { cancel: "never", cancelStatus: null, resumed: false, disarm: "session error" },
] as const)(
  "a delegated child whose task is cancelled $cancel (disarmed by $disarm) resumes at the reset: $resumed",
  ({ cancel, cancelStatus, resumed, disarm }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("task-cancel-usage-limit");
      // Set while the provider's usage-limit result is already on its way.
      let limitInFlight: Effect.Effect<void> = Effect.void;
      const turns: Array<StartedTurn> = [];
      const adapter = makeAdapter(cwd, turns, () => limitInFlight);
      const sweeps = new Map<string, Effect.Effect<void>>();
      const layerTest = makeLayer(adapter, sweeps);

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const sweep = Effect.andThen(
          Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
          worker.drain(),
        );
        const parentThreadId = ThreadId.make("thread:task-cancel-limit-parent");
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        const turnRunning = () =>
          watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-parent"),
          threadId: parentThreadId,
          projectId: ProjectId.make("project:task-cancel-limit"),
          title: "Parent",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const parentRunning = yield* turnRunning();
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-parent"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:start-parent"),
          text: "Delegate a review",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(parentRunning);

        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
        const childRunning = yield* turnRunning();
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate"),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Review the change",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* worker.drain();
        yield* Fiber.join(childRunning);
        const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
        const childThreadId = task.childThreadId!;
        const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
        const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
          .providerTurns[0]!;

        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:task-cancel-limit"),
          requestNamespace: "provider-session:task-cancel-limit",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:task-cancel-limit",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const cancelTask = Effect.gen(function* () {
          const result = yield* service.cancelTask(scope, {
            taskId: task.id,
            clientRequestId: "cancel-task",
          });
          yield* worker.drain();
          return result.status;
        });

        const now = yield* DateTime.now;
        const childFailed = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === child.turn.runId &&
            event.payload.status === "failed",
        );
        const hitLimit = Effect.forEach(
          [
            {
              type: "provider_turn.updated",
              driver,
              providerTurn: { ...childTurn, status: "failed", completedAt: now },
            },
            {
              type: "turn.terminal",
              driver,
              providerThreadId: childTurn.providerThreadId,
              providerTurnId: childTurn.id,
              runOrdinal: child.turn.runOrdinal,
              failureItemOrdinal: 1,
              status: "failed",
              failure: {
                class: "usage_limit",
                message: "Claude usage limit reached.",
                code: null,
                retryable: null,
                resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
              },
              threadDisposition: "reusable",
            },
          ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
          (event) => Queue.offer(child.events, event),
          { discard: true },
        );
        let cancelled: string | null = null;
        if (cancel === "as its limit lands") {
          limitInFlight = hitLimit;
          cancelled = yield* cancelTask;
        } else {
          yield* hitLimit;
        }
        yield* Fiber.join(childFailed);
        yield* worker.drain();

        // The sweep runs every few seconds, so it arms the child before a parent reacts.
        yield* sweep;
        if (cancel === "after its limit") cancelled = yield* cancelTask;
        assert.equal(cancelled, cancelStatus);
        if (disarm) {
          // Event delivery runs on the test clock; this lets the failure's reaction land first.
          yield* TestClock.adjust("1 second");
          yield* orchestrator.recoverDelegatedTasks;
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.map(
              (entry) => entry.status,
            ),
            ["running"],
          );
          const recovery = (yield* orchestrator.getThreadProjection(childThreadId)).thread
            .limitRecovery!;
          const parentHeard = yield* watch(
            (event) =>
              event.type === "subagent.updated" &&
              event.threadId === parentThreadId &&
              event.payload.status !== "running",
          );
          if (disarm === "auto-resume off") {
            yield* orchestrator.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make("disarm-child"),
              threadId: childThreadId,
              limitRecovery: {
                runId: recovery.runId,
                resetAt: recovery.resetAt,
                autoResume: false,
              },
            });
          } else if (disarm === "session error") {
            const session = (yield* orchestrator.getThreadProjection(childThreadId))
              .providerSessions[0]!;
            yield* (yield* EventSink.EventSinkV2).write({
              commandId: CommandId.make("child-session-error"),
              events: [
                {
                  id: EventId.make("event:child-session-error"),
                  type: "provider-session.updated",
                  threadId: childThreadId,
                  providerInstanceId: session.providerInstanceId,
                  occurredAt: yield* DateTime.now,
                  payload: {
                    ...session,
                    status: "error",
                    lastError: "Provider event stream ended unexpectedly.",
                  },
                },
              ],
            });
          } else if (disarm === "archive") {
            yield* orchestrator.dispatch({
              type: "thread.archive",
              commandId: CommandId.make("archive-child"),
              threadId: childThreadId,
            });
            yield* orchestrator.dispatch({
              type: "thread.unarchive",
              commandId: CommandId.make("unarchive-child"),
              threadId: childThreadId,
            });
          } else {
            // The thread now names another provider, so the resume at the reset is refused.
            const childThread = (yield* orchestrator.getThreadProjection(childThreadId)).thread;
            yield* (yield* EventSink.EventSinkV2).write({
              commandId: CommandId.make("switch-child-provider"),
              events: [
                {
                  id: EventId.make("event:switch-child-provider"),
                  type: "thread.metadata-updated",
                  threadId: childThreadId,
                  occurredAt: yield* DateTime.now,
                  payload: {
                    ...childThread,
                    providerInstanceId: ProviderInstanceId.make("codex"),
                  },
                },
              ],
            });
            yield* TestClock.adjust("1 minute");
            yield* sweep;
            assert.isFalse(
              (yield* orchestrator.getThreadProjection(childThreadId)).thread.limitRecovery!
                .autoResume,
            );
          }
          yield* Fiber.join(parentHeard);
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.map(
              (entry) => entry.status,
            ),
            ["failed"],
          );
        }

        yield* TestClock.adjust("1 minute");
        yield* sweep;
        const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
        assert.deepEqual(
          childAfter.messages.flatMap((message) => (message.role === "user" ? [message.text] : [])),
          resumed ? ["Review the change", "Continue where you left off."] : ["Review the change"],
        );
      }).pipe(Effect.provide(layerTest));
    }),
);

// task_cancel promises to stop the task's queued turns in its child thread. A follow-up the
// parent queued there with thread_send is one of them, and a held leftover blocks
// "Turn into project" as unfinished work.
it.effect("task_cancel cancels the follow-up its parent queued in the child", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("task-cancel-queued-follow-up");
    const turns: Array<StartedTurn> = [];
    // Set once the child runs: the provider confirms Stop by ending its turn.
    let onInterrupt: Effect.Effect<void> = Effect.void;
    const layerTest = makeLayer(
      makeAdapter(cwd, turns, () => onInterrupt),
      new Map(),
    );

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const parentThreadId = ThreadId.make("thread:task-cancel-follow-up-parent");
      const turnRunning = () =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-parent"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:task-cancel-follow-up"),
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const parentRunning = yield* turnRunning();
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:start-parent"),
        text: "Delegate a long task",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(parentRunning);

      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      const childRunning = yield* turnRunning();
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Run sleep 150",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();
      yield* Fiber.join(childRunning);
      const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      const childThreadId = task.childThreadId!;
      const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
      const childTurn = (yield* orchestrator.getThreadProjection(childThreadId)).providerTurns[0]!;
      const now = yield* DateTime.now;
      onInterrupt = Effect.forEach(
        [
          {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...childTurn, status: "interrupted", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver,
            providerThreadId: childTurn.providerThreadId,
            providerTurnId: childTurn.id,
            runOrdinal: child.turn.runOrdinal,
            status: "interrupted",
            failure: null,
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
        (event) => Queue.offer(child.events, event),
        { discard: true },
      );

      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:task-cancel-follow-up"),
        requestNamespace: "provider-session:task-cancel-follow-up",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:task-cancel-follow-up",
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const sent = yield* service.sendToThread(scope, {
        threadId: childThreadId,
        message: "Also check the logs",
        mode: "queue",
        clientRequestId: "queue-follow-up",
      });
      yield* worker.drain();
      assert.equal(sent.status, "queued");

      const cancelled = yield* service.cancelTask(scope, {
        taskId: task.id,
        clientRequestId: "cancel-task",
      });
      yield* worker.drain();
      assert.equal(cancelled.status, "cancel_requested");

      const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
      assert.equal(
        childAfter.runs.find((run) => run.id === child.turn.runId)?.status,
        "interrupted",
      );
      const followUp = childAfter.runs.find((run) => run.id === sent.runId)!;
      assert.equal(followUp.status, "cancelled");
      assert.isFalse(Orchestrator.threadHasUnfinishedWork(childAfter));
    }).pipe(Effect.provide(layerTest));
  }),
);

// A parent whose turn ended while its delegate keeps running, as thread_list shows it.
const withListedDelegate = <A, E>(
  check: (input: {
    readonly service: OrchestratorMcpService.OrchestratorMcpService["Service"];
    readonly parentThreadId: ThreadId;
    readonly otherThreadId: ThreadId;
    readonly taskId: NodeId;
    readonly listedTaskId: string;
    readonly scopeOf: (threadId: ThreadId) => McpInvocationScope;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("task-listed-delegate");
    const turns: Array<StartedTurn> = [];
    const layerTest = makeLayer(
      makeAdapter(cwd, turns, () => Effect.void),
      new Map(),
    );

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const projectId = ProjectId.make("project:task-listed-delegate");
      const parentThreadId = ThreadId.make("thread:task-listed-delegate-parent");
      const otherThreadId = ThreadId.make("thread:task-listed-delegate-other");
      const turnRunning = () =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-parent"),
        threadId: parentThreadId,
        projectId,
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-other"),
        threadId: otherThreadId,
        projectId,
        title: "Other",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const parentRunning = yield* turnRunning();
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:start-parent"),
        text: "Delegate a long task",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(parentRunning);

      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      const childRunning = yield* turnRunning();
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Run sleep 900",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();
      yield* Fiber.join(childRunning);
      const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;

      // The parent ends its turn while its delegate keeps running.
      const parent = turns.find((entry) => entry.turn.threadId === parentThreadId)!;
      const parentTurn = (yield* orchestrator.getThreadProjection(parentThreadId))
        .providerTurns[0]!;
      const parentSettled = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === parentRun.id &&
            event.payload.status !== "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const now = yield* DateTime.now;
      yield* Effect.forEach(
        [
          {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...parentTurn, status: "completed", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver,
            providerThreadId: parentTurn.providerThreadId,
            providerTurnId: parentTurn.id,
            runOrdinal: parent.turn.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
        (event) => Queue.offer(parent.events, event),
        { discard: true },
      );
      yield* Fiber.join(parentSettled);
      yield* worker.drain();

      const scopeOf = (threadId: ThreadId): McpInvocationScope => ({
        environmentId: EnvironmentId.make("environment:task-listed-delegate"),
        requestNamespace: `provider-session:${threadId}`,
        thread: {
          threadId,
          providerSessionId: `provider-session:${threadId}`,
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      });
      const owner = scopeOf(parentThreadId);
      const listed = yield* service.listThreads(owner, { allProjects: true });
      const pending = listed.threads.find(
        (thread) => thread.threadId === parentThreadId,
      )!.pendingBackgroundTasks;
      const row = (pending ?? []).find((entry) => entry.childThreadId === task.childThreadId);
      assert.isDefined(row);

      yield* check({
        service,
        parentThreadId,
        otherThreadId,
        taskId: task.id,
        listedTaskId: row!.taskId,
        scopeOf,
      });
    }).pipe(Effect.provide(layerTest));
  });

// The id thread_list shows for a delegate must be one task_status and task_cancel take.
it.effect("task_status takes the id thread_list shows for a running delegate", () =>
  withListedDelegate(({ service, parentThreadId, listedTaskId, scopeOf }) =>
    Effect.gen(function* () {
      const status = yield* service
        .taskStatus(scopeOf(parentThreadId), NodeId.make(listedTaskId))
        .pipe(Effect.result);
      assert.isTrue(
        Result.isSuccess(status),
        `task_status rejected the listed id ${listedTaskId}: ${Result.isFailure(status) ? status.failure.message : ""}`,
      );
    }),
  ),
);

// Only the delegating thread can reach its task. Any other thread is told which thread owns it.
it.effect("task_status from another thread names the thread that owns the task", () =>
  withListedDelegate(({ service, parentThreadId, otherThreadId, taskId, scopeOf }) =>
    Effect.gen(function* () {
      const failure = yield* service.taskStatus(scopeOf(otherThreadId), taskId).pipe(Effect.flip);
      assert.equal(failure.code, "task_not_found");
      assert.include(failure.message, parentThreadId);
    }),
  ),
);

// The limit resets at night with no client connected: the server's own sweep resumes both.
it.effect.each([
  { ending: "the child finishes", refusal: null },
  { ending: "the parent hears of undated refusals", refusal: "undated" },
  { ending: "the parent hears of refusals naming near resets", refusal: "near" },
] as const)(
  "a parent and its delegated child both resume at the reset, then $ending",
  ({ refusal }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("limit-parent-and-child");
      const turns: Array<StartedTurn> = [];
      const sweeps = new Map<string, Effect.Effect<void>>();
      const layerTest = makeLayer(
        makeAdapter(cwd, turns, () => Effect.void),
        sweeps,
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sweep = Effect.andThen(
          Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
          worker.drain(),
        );
        const parentThreadId = ThreadId.make("thread:limit-parent");
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        const turnRunning = (threadId: ThreadId) =>
          watch(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId === threadId &&
              event.payload.status === "running",
          );
        const lastTurn = (threadId: ThreadId) =>
          turns.findLast((entry) => entry.turn.threadId === threadId)!;
        const limitAt = (resetAt: DateTime.Utc | null) =>
          ({
            class: "usage_limit",
            message: "Claude API rate limit reached. Try again later.",
            code: "api_error_429",
            retryable: true,
            resetAt: resetAt && DateTime.formatIso(resetAt),
          }) as const;
        const endTurn = Effect.fn(function* (
          threadId: ThreadId,
          failure: ReturnType<typeof limitAt> | null,
        ) {
          const entry = lastTurn(threadId);
          const providerTurn = (yield* orchestrator.getThreadProjection(
            threadId,
          )).providerTurns.find((turn) => turn.runAttemptId === entry.turn.attemptId)!;
          const now = yield* DateTime.now;
          const ended = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === entry.turn.runId &&
              (event.payload.status === "failed" || event.payload.status === "completed"),
          );
          yield* Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  ...providerTurn,
                  status: failure === null ? "completed" : "failed",
                  completedAt: now,
                },
              },
              failure === null
                ? {
                    type: "turn.terminal",
                    driver,
                    providerThreadId: providerTurn.providerThreadId,
                    providerTurnId: providerTurn.id,
                    runOrdinal: entry.turn.runOrdinal,
                    status: "completed",
                    failure: null,
                    threadDisposition: "reusable",
                  }
                : {
                    type: "turn.terminal",
                    driver,
                    providerThreadId: providerTurn.providerThreadId,
                    providerTurnId: providerTurn.id,
                    runOrdinal: entry.turn.runOrdinal,
                    failureItemOrdinal: 1,
                    status: "failed",
                    failure,
                    threadDisposition: "reusable",
                  },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(entry.events, event),
            { discard: true },
          );
          yield* Fiber.join(ended);
          yield* worker.drain();
        });
        const userTexts = (threadId: ThreadId) =>
          Effect.map(orchestrator.getThreadProjection(threadId), (projection) =>
            projection.messages.flatMap((message) =>
              message.role === "user" ? [message.text] : [],
            ),
          );
        const sendParent = Effect.fn(function* (text: string, createdBy: "user" | "agent") {
          const running = yield* turnRunning(parentThreadId);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send:${text}`),
            threadId: parentThreadId,
            messageId: MessageId.make(`message:${text}`),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy,
            creationSource: createdBy === "user" ? "web" : "server",
          });
          yield* worker.drain();
          yield* Fiber.join(running);
        });

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-parent"),
          threadId: parentThreadId,
          projectId: ProjectId.make("project:limit-parent"),
          title: "Parent",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* sendParent("Delegate a review", "user");
        // An earlier limit already armed, resumed, and spent the parent's recovery.
        yield* endTurn(parentThreadId, limitAt(DateTime.add(yield* DateTime.now, { hours: 1 })));
        yield* sweep;
        yield* TestClock.adjust("1 hour");
        const resumed = yield* turnRunning(parentThreadId);
        yield* sweep;
        yield* Fiber.join(resumed);

        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
        const childRunning = yield* watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        );
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate"),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Review the change",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* worker.drain();
        yield* Fiber.join(childRunning);
        const childThreadId = (yield* orchestrator.getThreadProjection(parentThreadId))
          .subagents[0]!.childThreadId!;
        yield* endTurn(parentThreadId, null);

        const resetAt = DateTime.add(yield* DateTime.now, { hours: 3 });
        yield* endTurn(childThreadId, limitAt(resetAt));
        yield* sweep;
        // Something else wakes the parent into the same limit.
        yield* sendParent("Pull request merged", "agent");
        yield* endTurn(parentThreadId, limitAt(resetAt));
        yield* sweep;

        // The paused child is still working, not a failure for its parent to act on.
        const parentPaused = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.deepEqual(
          parentPaused.subagents.map((task) => task.status),
          ["running"],
        );
        assert.isFalse(
          (yield* userTexts(parentThreadId)).some((text) => text.startsWith("Delegated task")),
        );

        yield* TestClock.adjust("3 hours");
        const childResumed = yield* turnRunning(childThreadId);
        yield* sweep;
        yield* Fiber.join(childResumed);
        assert.equal((yield* userTexts(childThreadId)).at(-1), "Continue where you left off.");
        assert.equal((yield* userTexts(parentThreadId)).at(-1), "Continue where you left off.");
        assert.equal(
          (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)?.status,
          "running",
        );

        // This provider reports no usage, so only the retry steps bound the refusals.
        const refuse = Effect.gen(function* () {
          const near = DateTime.add(yield* DateTime.now, { seconds: 5 });
          yield* endTurn(childThreadId, limitAt(refusal === "near" ? near : null));
          yield* sweep;
        });
        if (refusal !== null) {
          for (const minutes of [2, 5, 15]) {
            yield* refuse;
            assert.equal(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]?.status,
              "running",
            );
            yield* TestClock.adjust(`${minutes} minutes`);
            const retried = yield* turnRunning(childThreadId);
            yield* sweep;
            yield* Fiber.join(retried);
          }
        }

        // The child's last turn ends the task it started.
        const parentHeard = yield* watch(
          (event) =>
            event.type === "subagent.updated" &&
            event.threadId === parentThreadId &&
            event.payload.status !== "running",
        );
        yield* refusal === null ? endTurn(childThreadId, null) : refuse;
        yield* Fiber.join(parentHeard);
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.map(
            (task) => task.status,
          ),
          [refusal === null ? "completed" : "failed"],
        );
      }).pipe(Effect.provide(layerTest));
    }),
);
