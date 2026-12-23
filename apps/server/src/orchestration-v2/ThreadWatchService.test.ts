import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as Replay from "../../testkit/ProviderReplayHarness.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadWatch from "./ThreadWatchService.ts";
import { THREAD_WATCH_BATCH_MS } from "./ThreadWatchStore.ts";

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

const create = Effect.fnUntraced(function* (threadId: ThreadId, projectId = project) {
  const orchestration = yield* Orchestrator.OrchestratorV2;
  yield* orchestration.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId,
    title: threadId,
    modelSelection: { instanceId, model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "agent",
    creationSource: "mcp",
  });
});

const send = Effect.fnUntraced(function* (threadId: ThreadId, title: string) {
  const orchestration = yield* Orchestrator.OrchestratorV2;
  yield* orchestration.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`send:${threadId}:${title}`),
    messageId: MessageId.make(`message:${threadId}:${title}`),
    threadId,
    text: title,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "mcp",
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
  return messages.filter((message) => message.id.startsWith("message:thread-watch:"));
});

const awaitWake = Effect.gen(function* () {
  const orchestration = yield* Orchestrator.OrchestratorV2;
  yield* orchestration.streamStoredEventsFrom({ threadId: coordinator, afterSequence: 0 }).pipe(
    Stream.filter(
      ({ event }) =>
        event.type === "message.updated" && event.payload.id.startsWith("message:thread-watch:"),
    ),
    Stream.runHead,
  );
});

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
      const service = yield* ThreadWatch.make;
      yield* service.start();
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

it.effect(
  "rearms for the next update when an earlier blocker resolves, and Stop removes later wakes",
  () =>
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
      expect((yield* service.list(coordinator)).threads).toHaveLength(0);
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
