import { expect, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2Notification } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as Replay from "../../testkit/ProviderReplayHarness.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as WatchHandlers from "../mcp/toolkits/threadWatch/handlers.ts";
import { ThreadWatchToolkit } from "../mcp/toolkits/threadWatch/tools.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadWatch from "./ThreadWatchService.ts";
import {
  makeStore,
  THREAD_WATCH_BATCH_MS,
  THREAD_WATCH_MESSAGE_PREFIX,
} from "./ThreadWatchStore.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("This test verifies persisted delivery without starting agents"),
} as ProviderAdapter.ProviderAdapter["Service"];

const database = Sqlite.layerMemory;
const testLayer = Layer.merge(
  Replay.layerWithRegistry(
    { name: "thread-watch" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  ),
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
).pipe(Layer.provideMerge(database), Layer.provideMerge(NodeCrypto.layer));

const coordinator = ThreadId.make("coordinator");
const first = ThreadId.make("first-lead");
const second = ThreadId.make("second-lead");
const quiet = ThreadId.make("quiet-lead");
const outsider = ThreadId.make("another-project");
const project = ProjectId.make("watch-project");

const create = Effect.fnUntraced(function* (
  threadId: ThreadId,
  projectId = project,
  interactionMode: "default" | "plan" = "default",
) {
  const orchestration = yield* Orchestrator.OrchestratorV2;
  yield* orchestration.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId,
    title: threadId,
    modelSelection: { instanceId, model: "test-model" },
    runtimeMode: "full-access",
    interactionMode,
    branch: null,
    worktreePath: null,
    createdBy: "agent",
    creationSource: "mcp",
  });
});

const send = Effect.fnUntraced(function* (
  threadId: ThreadId,
  title: string,
  notification?: OrchestrationV2Notification,
  messageId = MessageId.make(`message:${threadId}:${title}`),
) {
  const orchestration = yield* Orchestrator.OrchestratorV2;
  yield* orchestration.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`send:${threadId}:${title}`),
    messageId,
    threadId,
    text: title,
    attachments: [],
    dispatchMode: { type: notification === undefined ? "start_immediately" : "queue_after_active" },
    createdBy: "agent",
    creationSource: notification === undefined ? "mcp" : "server",
    ...(notification === undefined ? {} : { notification }),
  });
});

const finish = Effect.fnUntraced(function* (
  threadId: ThreadId,
  status: "completed" | "failed" | "interrupted",
) {
  const orchestration = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const { runs } = yield* orchestration.getThreadProjection(threadId);
  const run = runs.at(-1)!;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      {
        type: "run.updated",
        id: EventId.make(`finish:${run.id}:${status}`),
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status, startedAt: run.startedAt ?? now, completedAt: now },
      },
    ],
  });
});

const wakes = Effect.gen(function* () {
  const orchestration = yield* Orchestrator.OrchestratorV2;
  const { messages } = yield* orchestration.getThreadProjection(coordinator);
  return messages.filter((message) => message.id.startsWith(THREAD_WATCH_MESSAGE_PREFIX));
});

const awaitWakeAfter = Effect.fnUntraced(function* (afterSequence: number) {
  const orchestration = yield* Orchestrator.OrchestratorV2;
  yield* orchestration.streamStoredEventsFrom({ threadId: coordinator, afterSequence }).pipe(
    Stream.filter(
      ({ event }) =>
        event.type === "message.updated" &&
        event.payload.id.startsWith(THREAD_WATCH_MESSAGE_PREFIX),
    ),
    Stream.runHead,
  );
});
const awaitWake = awaitWakeAfter(0);

it.effect("delivers an MCP lead signal through the watch worker and acknowledges it", () =>
  Effect.gen(function* () {
    yield* create(coordinator);
    yield* create(first);
    yield* send(coordinator, "coordinate");
    const toolkit = yield* ThreadWatchToolkit;
    const caller = (threadId: ThreadId) =>
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("local"),
        requestNamespace: threadId,
        thread: { threadId, providerSessionId: threadId, providerInstanceId: instanceId },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      });
    expect(
      (yield* toolkit
        .handle("watch_thread", { threadId: first, wakeOnDone: false, manageContext: true })
        .pipe(Stream.unwrap, Stream.runCollect, caller(coordinator))).at(-1)?.result,
    ).toMatchObject({ watching: true });
    yield* finish(coordinator, "completed");
    yield* send(first, "assigned");
    expect(
      (yield* toolkit
        .handle("thread_signal", { event: "blocked", summary: "Need approval" })
        .pipe(Stream.unwrap, Stream.runCollect, caller(first))).at(-1)?.result,
    ).toMatchObject({ recorded: true });
    const store = yield* makeStore;
    expect((yield* store.byLead(first))[0]?.event).toBe("blocked");
    yield* TestClock.adjust(THREAD_WATCH_BATCH_MS);
    yield* awaitWake;
    expect((yield* wakes)[0]?.text).toContain("Need approval");
    expect((yield* store.byLead(first))[0]?.pending_at).toBeNull();
  }).pipe(
    Effect.provide(
      Layer.merge(
        McpToolAccess.HandlersLayer.layer(WatchHandlers.layer),
        ThreadWatch.layerWorker,
      ).pipe(
        Layer.provideMerge(ThreadWatch.layer),
        Layer.provideMerge(ThreadManagement.layer),
        Layer.provideMerge(CommandReceiptStore.layer),
        Layer.provideMerge(testLayer),
      ),
    ),
  ),
);

const watch = (
  service: Effect.Success<typeof ThreadWatch.make>,
  id: ThreadId,
  wakeOnDone = false,
) => service.set(coordinator, id, { wakeOnDone, manageContext: true }, () => Effect.void);

it.effect("batches pending statuses across a worker restart and commits delivery once", () =>
  Effect.gen(function* () {
    for (const id of [coordinator, first, second, quiet]) yield* create(id);
    yield* send(coordinator, "coordinate");
    yield* finish(coordinator, "completed");

    const original = yield* ThreadWatch.make;
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* original.start();
        yield* watch(original, first);
        yield* watch(original, second, true);
        yield* watch(original, quiet);
        yield* original.signal(first, "blocked", "Needs a dependency");
        yield* original.signal(first, "blocked", "Needs  a dependency");
        yield* original.signal(second, "done", "Dependency is ready");
        yield* original.signal(quiet, "done", "Routine completion");
        yield* TestClock.adjust(THREAD_WATCH_BATCH_MS - 1);
        expect(yield* wakes).toHaveLength(0);
      }),
    );

    const restarted = yield* ThreadWatch.make;
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* restarted.start();
        yield* TestClock.adjust(1);
        yield* awaitWake;
        const messages = yield* wakes;
        expect(messages).toHaveLength(1);
        expect(messages[0]?.text).toContain("Needs a dependency");
        expect(messages[0]?.text).toContain("Dependency is ready");
        expect(messages[0]?.text).not.toContain("Routine completion");
        const store = yield* makeStore;
        expect((yield* store.byWatcher(coordinator)).map((row) => row.pending_at)).toEqual([
          null,
          null,
          null,
        ]);
        expect(
          (yield* restarted.list(coordinator)).threads.find((row) => row.threadId === quiet)?.status
            ?.event,
        ).toBe("done");
      }),
    );

    const again = yield* ThreadWatch.make;
    yield* again.start();
    yield* finish(coordinator, "completed");
    yield* again.signal(first, "blocked", "Needs a dependency");
    yield* TestClock.adjust(THREAD_WATCH_BATCH_MS * 2);
    expect(yield* wakes).toHaveLength(1);
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "defers while the coordinator works and honors resolution, removal and project isolation",
  () =>
    Effect.gen(function* () {
      for (const id of [coordinator, first, second, quiet]) yield* create(id);
      yield* create(outsider, ProjectId.make("isolated-project"));
      const planner = ThreadId.make("plan-only");
      yield* create(planner, project, "plan");
      const service = yield* ThreadWatch.make;
      yield* service.start();
      expect(yield* Effect.flip(watch(service, planner))).toMatchObject({
        code: "invalid_request",
      });
      yield* send(coordinator, "coordinate");
      yield* watch(service, first);
      yield* watch(service, second);
      yield* watch(service, quiet);
      expect(yield* Effect.flip(watch(service, outsider))).toMatchObject({
        code: "invalid_request",
      });
      expect(
        yield* Effect.flip(
          service.set(
            first,
            coordinator,
            { wakeOnDone: true, manageContext: false },
            () => Effect.void,
          ),
        ),
      ).toMatchObject({ code: "invalid_request" });
      expect((yield* service.list(outsider)).threads).toHaveLength(0);
      expect(yield* service.signal(outsider, "blocked", "Unrelated")).toMatchObject({
        recorded: false,
      });

      yield* service.signal(first, "blocked", "Still needs help");
      yield* service.signal(second, "decision", "Obsolete question");
      yield* service.signal(quiet, "blocked", "Removed watch");
      yield* TestClock.adjust(THREAD_WATCH_BATCH_MS);
      expect(yield* wakes).toHaveLength(0);
      yield* service.signal(second, "resolved", "Handled independently");
      yield* service.remove(coordinator, quiet);
      yield* finish(coordinator, "completed");
      yield* TestClock.adjust(1);
      yield* awaitWake;
      const messages = yield* wakes;
      expect(messages).toHaveLength(1);
      expect(messages[0]?.text).toContain("Still needs help");
      expect(messages[0]?.text).not.toContain("Obsolete question");
      expect(messages[0]?.text).not.toContain("Removed watch");
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "an adopted active lead reports a terminal interruption and routine completion stays quiet",
  () =>
    Effect.gen(function* () {
      for (const id of [coordinator, first, second]) yield* create(id);
      const service = yield* ThreadWatch.make;
      yield* service.start();
      yield* send(coordinator, "coordinate");
      yield* finish(coordinator, "completed");
      yield* send(first, "started before adoption");
      yield* watch(service, first);
      yield* watch(service, second);
      yield* send(second, "routine work");
      yield* finish(second, "completed");
      yield* TestClock.adjust(THREAD_WATCH_BATCH_MS * 2);
      expect(yield* wakes).toHaveLength(0);
      yield* finish(first, "interrupted");
      yield* TestClock.adjust(THREAD_WATCH_BATCH_MS * 2);
      yield* awaitWake;
      expect((yield* wakes)[0]?.text).toContain("Lead run interrupted");
      expect(
        (yield* service.list(coordinator)).threads.find((row) => row.threadId === first)?.status
          ?.event,
      ).toBe("interrupted");
    }).pipe(Effect.provide(testLayer)),
);

it.effect("rearms after resolution and preserves quiet subscriptions across coordinator Stop", () =>
  Effect.gen(function* () {
    for (const id of [coordinator, first, second]) yield* create(id);
    const service = yield* ThreadWatch.make;
    yield* service.start();
    yield* send(coordinator, "coordinate");
    yield* finish(coordinator, "completed");
    yield* watch(service, first);
    yield* watch(service, second);
    yield* service.signal(first, "blocked", "First blocker");
    yield* TestClock.adjust(THREAD_WATCH_BATCH_MS / 2);
    yield* service.signal(second, "decision", "Second update");
    yield* service.signal(first, "resolved", "Resolved without intervention");
    yield* TestClock.adjust(THREAD_WATCH_BATCH_MS / 2);
    expect(yield* wakes).toHaveLength(0);
    yield* TestClock.adjust(THREAD_WATCH_BATCH_MS / 2);
    yield* awaitWake;
    expect((yield* wakes)[0]?.text).toContain("Second update");

    yield* finish(coordinator, "completed");
    yield* service.signal(first, "decision", "A later update");
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.stop",
      threadId: coordinator,
      commandId: CommandId.make("stop-coordinator"),
    });
    yield* TestClock.adjust(THREAD_WATCH_BATCH_MS);
    expect(yield* wakes).toHaveLength(1);
    expect((yield* service.list(coordinator)).threads).toHaveLength(2);
    expect(yield* service.signal(first, "blocked", "After Stop")).toEqual({ recorded: true });
    yield* TestClock.adjust(THREAD_WATCH_BATCH_MS);
    expect(yield* wakes).toHaveLength(1);
    expect((yield* service.list(coordinator)).threads[0]?.status?.summary).toBe("After Stop");
    const before = yield* orchestrator.getThreadEventSequence(coordinator);
    yield* send(coordinator, "resume");
    yield* finish(coordinator, "completed");
    expect((yield* (yield* makeStore).byWatcher(coordinator))[0]?.paused).toBe(0);
    yield* TestClock.adjust(THREAD_WATCH_BATCH_MS);
    yield* awaitWakeAfter(before);
    expect(yield* wakes).toHaveLength(2);
    expect((yield* wakes)[1]?.text).toContain("After Stop");
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["user", "agent"] as const)(
  "Stop by %s on a lead stays visible and quiet through background work",
  (actor) =>
    Effect.gen(function* () {
      yield* create(coordinator);
      yield* create(first);
      const service = yield* ThreadWatch.make;
      yield* service.start();
      yield* send(coordinator, "coordinate");
      yield* finish(coordinator, "completed");
      yield* watch(service, first);
      yield* send(first, "assigned");
      yield* service.signal(first, "decision", "What retention?");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.stop",
        threadId: first,
        commandId: CommandId.make("stop-lead"),
        ...(actor === "agent" ? { stoppedBy: { threadId: coordinator } } : {}),
      });
      yield* send(first, "/compact");
      yield* finish(first, "completed");
      yield* send(first, "PR update", reviewWake);
      yield* finish(first, "completed");
      yield* TestClock.adjust(THREAD_WATCH_BATCH_MS * 2);
      expect(yield* wakes).toHaveLength(0);
      expect((yield* service.list(coordinator)).threads[0]?.status).toMatchObject({
        event: "stopped",
        summary: `Stopped by ${actor}. What retention?`,
      });
      expect(yield* service.signal(first, "blocked", "late signal")).toEqual({ recorded: false });
      yield* send(first, "Another update", reviewWake);
      yield* orchestrator.dispatch({
        type: "thread.stop",
        threadId: first,
        commandId: CommandId.make("stop-again"),
        ...(actor === "user" ? { stoppedBy: { threadId: coordinator } } : {}),
      });
      expect((yield* service.list(coordinator)).threads[0]?.status).toMatchObject({
        event: "stopped",
        summary: "Stopped by user. What retention?",
      });
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  "resume",
  "queue.resume",
  "queued-run.start",
  "thread_send",
  "held thread_send",
] as const)(
  "matches delivery for both watch roles to the queue state after Stop via %s",
  (action) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* ThreadWatch.make;
      yield* service.start();
      yield* create(coordinator);
      yield* create(first);
      yield* watch(service, first);
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      for (const threadId of [coordinator, first]) {
        yield* send(threadId, "initial");
        const dispatch = {
          type: "message.dispatch" as const,
          threadId,
          createdBy: "user" as const,
          creationSource: "web" as const,
          commandId: CommandId.make(`work:${threadId}`),
          messageId: MessageId.make(`work:${threadId}`),
          attachments: [],
        };
        if (action !== "resume" && action !== "thread_send") {
          yield* orchestrator.dispatch({
            ...dispatch,
            text: "Next item",
            dispatchMode: { type: "queue_after_active" },
          });
        }
        yield* orchestrator.dispatch({
          type: "thread.stop",
          threadId,
          commandId: CommandId.make(`stop:${threadId}`),
        });
        yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["checkpoint.capture"],
          reason: "No checkpoint worker in the replay harness",
        });
        const { runs } = yield* orchestrator.getThreadProjection(threadId);
        const commandId = CommandId.make(`resume:${threadId}`);
        if (action === "thread_send" || action === "held thread_send") {
          const management = yield* ThreadManagement.ThreadManagementService;
          const { run } = yield* management.sendToThread({
            projectId: project,
            threadId,
            commandId,
            messageId: MessageId.make(`queued:${threadId}`),
            mode: "queue",
            text: "Next assignment",
            attachments: [],
            createdBy: "agent",
            creationSource: "mcp",
          });
          if (action === "held thread_send") {
            expect(run).toMatchObject({ status: "queued", queueHeld: true });
            continue;
          }
          expect(run.status).toBe("starting");
        } else if (action === "resume") {
          yield* orchestrator.dispatch({
            ...dispatch,
            text: "",
            dispatchMode: { type: "start_immediately" },
            manualContinuationOfRunId: runs[0]!.id,
          });
        } else {
          const held = runs.find((run) => run.status === "queued");
          expect(held?.queueHeld).toBe(true);
          yield* orchestrator.dispatch(
            action === "queue.resume"
              ? { type: action, commandId, threadId }
              : { type: action, commandId, threadId, runId: held!.id },
          );
        }
        expect((yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status).not.toBe(
          "queued",
        );
        yield* finish(threadId, "completed");
      }
      const store = yield* makeStore;
      if (action === "held thread_send") {
        expect((yield* store.byLead(first))[0]).toMatchObject({ paused: 1, event: "stopped" });
        expect(yield* service.signal(first, "blocked", "Still held")).toEqual({ recorded: false });
        return;
      }
      expect((yield* store.byLead(first))[0]).toMatchObject({ paused: 0, event: null });
      expect(yield* service.signal(first, "blocked", "Resumed")).toEqual({ recorded: true });
      yield* TestClock.adjust(THREAD_WATCH_BATCH_MS * 2);
      yield* awaitWake;
      expect((yield* wakes).map((message) => message.text)).toEqual([
        expect.stringContaining("Resumed"),
      ]);
    }).pipe(
      Effect.provide(
        ThreadManagement.layer.pipe(
          Layer.provideMerge(CommandReceiptStore.layer),
          Layer.provideMerge(testLayer),
        ),
      ),
    ),
);

it.effect("a terminal failure keeps the outstanding decision in the batch and the roster", () =>
  Effect.gen(function* () {
    yield* create(coordinator);
    yield* create(first);
    const service = yield* ThreadWatch.make;
    yield* service.start();
    yield* send(coordinator, "coordinate");
    yield* finish(coordinator, "completed");
    yield* watch(service, first);
    yield* send(first, "assigned");
    yield* service.signal(first, "decision", "7 or 30 days?");
    yield* finish(first, "failed");
    yield* TestClock.adjust(THREAD_WATCH_BATCH_MS * 2);
    expect(yield* wakes).toHaveLength(1);
    expect((yield* wakes)[0]?.text).toContain("7 or 30 days? Lead run failed.");
    expect((yield* service.list(coordinator)).threads[0]?.status).toMatchObject({
      event: "decision",
      summary: "7 or 30 days? Lead run failed.",
    });
    yield* send(first, "retry");
    expect((yield* service.list(coordinator)).threads[0]?.status).toMatchObject({
      event: "decision",
      summary: "7 or 30 days?",
    });
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "writes silent archive status and keeps a quota retry quiet until recovery is declined",
  () =>
    Effect.gen(function* () {
      for (const id of [coordinator, first, second]) yield* create(id);
      const service = yield* ThreadWatch.make;
      yield* service.start();
      yield* send(coordinator, "coordinate");
      yield* finish(coordinator, "completed");
      yield* watch(service, first);
      yield* watch(service, second);
      yield* send(first, "work paused on quota");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const { runs, thread } = yield* orchestrator.getThreadProjection(first);
      const run = runs[0]!;
      const now = yield* DateTime.now;
      const resetAt = DateTime.formatIso(DateTime.add(now, { hours: 2 }));
      const recovery = { runId: run.id, resetAt, autoResume: true };
      yield* sink.write({
        events: [
          {
            type: "turn-item.updated",
            id: EventId.make("quota-item"),
            threadId: first,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("quota-error"),
              type: "error",
              status: "failed",
              threadId: first,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              title: "Quota exhausted",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "usage_limit",
                message: "Quota exhausted",
                code: null,
                retryable: true,
                resetAt,
              },
            },
          },
          {
            type: "thread.metadata-updated",
            id: EventId.make("quota-arm"),
            threadId: first,
            occurredAt: now,
            payload: { ...thread, limitRecovery: recovery },
          },
          {
            type: "run.updated",
            id: EventId.make("quota-failure"),
            threadId: first,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "failed", startedAt: now, completedAt: now },
          },
        ],
      });
      yield* service.signal(second, "blocked", "Pending when archived");
      yield* orchestrator.dispatch({
        type: "thread.archive",
        threadId: second,
        commandId: CommandId.make("archive-lead"),
      });
      yield* TestClock.adjust(THREAD_WATCH_BATCH_MS * 2);
      expect(yield* wakes).toHaveLength(0);
      const states = (yield* service.list(coordinator)).threads;
      expect(states.find((row) => row.threadId === first)?.status).toBeNull();
      expect(states.find((row) => row.threadId === second)?.status?.event).toBe("archived");

      const declinedAt = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            type: "thread.metadata-updated",
            id: EventId.make("quota-declined"),
            threadId: first,
            occurredAt: declinedAt,
            payload: { ...thread, limitRecovery: { ...recovery, autoResume: false } },
          },
        ],
      });
      yield* TestClock.adjust(THREAD_WATCH_BATCH_MS * 2);
      yield* awaitWake;
      expect((yield* wakes)[0]?.text).toContain("Lead run failed");
      expect((yield* wakes)[0]?.text).not.toContain("Quota exhausted");
    }).pipe(Effect.provide(testLayer)),
);

const reviewWake = {
  source: { kind: "monitor" },
  outcome: "updated",
  summary: "New PR feedback",
} as const satisfies OrchestrationV2Notification;

const delegateWake = {
  source: { kind: "delegated_task", taskIds: [NodeId.make("completed-delegate")] },
  outcome: "completed",
  summary: "Delegate finished",
} as const satisfies OrchestrationV2Notification;

it.effect.each([reviewWake, delegateWake])(
  "reports terminal failure after $summary once",
  (notification) =>
    Effect.gen(function* () {
      yield* create(coordinator);
      yield* create(first);
      yield* send(coordinator, "coordinate");
      yield* finish(coordinator, "completed");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* ThreadWatch.make;
          yield* service.start();
          yield* watch(service, first);
          yield* send(first, "assigned work");
          yield* finish(first, "completed");
          yield* send(first, "ordinary follow-up", notification);
          yield* finish(first, "completed");
          yield* TestClock.adjust(THREAD_WATCH_BATCH_MS);
          expect(yield* wakes).toHaveLength(0);
          expect((yield* service.list(coordinator)).threads[0]?.status).toBeNull();

          yield* send(first, "follow-up that fails", notification);
          yield* finish(first, "failed");
          yield* TestClock.adjust(THREAD_WATCH_BATCH_MS * 2);
          yield* awaitWake;
          expect((yield* service.list(coordinator)).threads[0]?.status?.event).toBe("failed");
          expect((yield* wakes)[0]?.text).toContain("Lead run failed");
        }),
      );

      const restarted = yield* ThreadWatch.make;
      yield* restarted.start();
      yield* finish(coordinator, "completed");
      yield* TestClock.adjust(THREAD_WATCH_BATCH_MS * 2);
      expect(yield* wakes).toHaveLength(1);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "discards superseded failures and stays quiet for maintenance, watch wakes and done leads",
  () =>
    Effect.gen(function* () {
      yield* create(coordinator);
      yield* create(first);
      const service = yield* ThreadWatch.make;
      yield* service.start();
      yield* send(coordinator, "coordinate");
      yield* finish(coordinator, "completed");
      yield* watch(service, first);

      yield* send(first, "old review", reviewWake);
      yield* finish(first, "failed");
      yield* TestClock.adjust(1);
      expect((yield* service.list(coordinator)).threads[0]?.status?.event).toBe("failed");
      yield* send(first, "retry the review");
      yield* finish(first, "completed");
      yield* TestClock.adjust(THREAD_WATCH_BATCH_MS);
      expect(yield* wakes).toHaveLength(0);
      expect((yield* service.list(coordinator)).threads[0]?.status).toBeNull();

      yield* send(first, "/compact");
      yield* finish(first, "failed");
      yield* send(
        first,
        "old roster wake",
        {
          source: { kind: "system" },
          outcome: "completed",
          summary: "Watched thread updates",
        },
        MessageId.make(`${THREAD_WATCH_MESSAGE_PREFIX}former-coordinator`),
      );
      yield* finish(first, "failed");
      yield* TestClock.adjust(THREAD_WATCH_BATCH_MS * 2);
      expect((yield* service.list(coordinator)).threads[0]?.status).toBeNull();
      expect(yield* wakes).toHaveLength(0);

      yield* service.signal(first, "done", "Assignment finished");
      yield* send(first, "post-completion review", reviewWake);
      yield* finish(first, "failed");
      yield* TestClock.adjust(THREAD_WATCH_BATCH_MS * 2);
      expect(yield* wakes).toHaveLength(0);
      expect((yield* service.list(coordinator)).threads[0]?.status?.event).toBe("done");
    }).pipe(Effect.provide(testLayer)),
);

it.effect("retries a held batch when the coordinator checkpoint fails without an event", () =>
  Effect.gen(function* () {
    yield* create(coordinator);
    yield* create(first);
    const service = yield* ThreadWatch.make;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* service.start();
    yield* send(coordinator, "coordinate");
    yield* watch(service, first);
    const workerId = "fixture-worker";
    const turn = yield* outbox.claimNext({ lane: "turns", workerId });
    if (turn._tag === "Some") yield* outbox.succeed({ effectId: turn.value.id, workerId });
    const run = (yield* orchestrator.getThreadProjection(coordinator)).runs[0]!;
    const effectId = `effect:checkpoint.capture:${run.id}`;
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("capture"),
        threadId: coordinator,
        request: {
          type: "checkpoint.capture",
          scopeId: CheckpointScopeId.make("scope"),
          runId: run.id,
        },
      },
    ]);
    expect(yield* outbox.claimNext({ lane: "housekeeping", workerId })).toMatchObject({
      value: { id: effectId },
    });
    yield* finish(coordinator, "completed");
    yield* service.signal(first, "blocked", "Needs an answer");
    yield* TestClock.adjust(THREAD_WATCH_BATCH_MS * 2);
    expect(yield* wakes).toHaveLength(0);

    expect(yield* outbox.fail({ effectId, workerId, error: "Capture failed" })).toBe(true);
    yield* awaitWake;
    expect((yield* wakes)[0]?.text).toContain("Needs an answer");
    yield* TestClock.adjust(THREAD_WATCH_BATCH_MS);
    expect(yield* wakes).toHaveLength(1);
  }).pipe(Effect.provide(testLayer)),
);
