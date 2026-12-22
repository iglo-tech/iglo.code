import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  makeDynamicToolItem,
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const startAt = DateTime.makeUnsafe(startMs);
    const queries = yield* Queue.unbounded<number>();
    const settings = {
      autoResumeLimitedThreads: true,
      snoozeLimitedThreads: false,
    };

    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "usage-limit-recovery-worker" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer, runEffectWorker: false, settings },
    );
    const observedProjectionStore = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return ProjectionStore.ProjectionStoreV2.of({
          ...store,
          getLimitRecoveryCandidates: (now) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
              Effect.andThen(store.getLimitRecoveryCandidates(now)),
            ),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));

    const workerDeps = Layer.mergeAll(
      baseRuntime,
      observedProjectionStore,
      Scheduler.layer,
      ServerSettings.layerTest(settings),
    );

    const threadId = ThreadId.make("thread:limit-recovery-idle-sweep");
    const armedRunId = RunId.make("run:limit-recovery-armed");
    const failedRunId = RunId.make("run:limit-recovery-failed");

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      // Seed one armed thread whose resetAt is 60s ahead so SQLite reports a 60s wake time.
      const thread = makeThread(threadId, startAt, {
        limitRecovery: {
          runId: armedRunId,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 60_000)),
          autoResume: true,
        },
      });
      yield* sink.write({
        events: [
          threadCreatedEvent("event:limit-sweep:thread", thread, startAt),
          runEvent(
            "event:limit-sweep:armed-run",
            "run.created",
            makeRun(threadId, armedRunId, startAt, {
              status: "completed",
              completedAt: startAt,
            }),
            startAt,
          ),
        ],
      });

      yield* Layer.build(UsageLimitRecoveryWorker.layer);

      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);

      const streamingEvent: OrchestrationV2DomainEvent = turnItemUpdatedEvent(
        "event:limit-sweep:assistant-delta",
        {
          id: TurnItemId.make("item:limit-sweep:assistant"),
          threadId,
          runId: armedRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          startedAt: DateTime.makeUnsafe(startMs + 60_000),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(startMs + 60_000),
          type: "assistant_message",
          messageId: MessageId.make("message:limit-sweep:assistant"),
          text: "working",
          streaming: true,
        },
        DateTime.makeUnsafe(startMs + 60_000),
      );
      yield* sink.write({ events: [streamingEvent] });
      yield* TestClock.adjust("30 seconds");

      const failedAt = DateTime.makeUnsafe(startMs + 90_000);
      yield* sink.write({
        events: [
          runEvent(
            "event:limit-sweep:failed-run",
            "run.updated",
            makeRun(threadId, failedRunId, failedAt, {
              ordinal: 2,
              status: "failed",
              completedAt: failedAt,
            }),
            failedAt,
          ),
        ],
      });
      yield* TestClock.adjust("5 seconds");
      // A streaming item does not wake the worker; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(workerDeps));
  }),
);

it.effect("only the step resumes a workflow limit, including an arm persisted before restart", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const now = yield* DateTime.now;
    const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 1 }));
    const seed = (key: string, userMessageId: string, armed: boolean) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(key);
        const runId = RunId.make("run:" + key);
        const thread = makeThread(threadId, now, {
          ...(key === "normal"
            ? {
                workflowRun: {
                  environmentId: EnvironmentId.make("here"),
                  runId: "previous",
                  workflow: "fix",
                  step: "write",
                },
              }
            : {}),
          limitRecovery: armed ? { runId, resetAt, autoResume: true } : null,
        });
        const run = makeRun(threadId, runId, now, {
          ordinal: 2,
          status: "failed",
          completedAt: now,
          userMessageId: MessageId.make(userMessageId),
        });
        yield* sink.write({
          events: [
            threadCreatedEvent("create:" + key, thread),
            runEvent("run:" + key, "run.created", run, now),
            turnItemUpdatedEvent("error:" + key, {
              ...makeDynamicToolItem(threadId, TurnItemId.make("item:" + key), now, {
                runId,
                status: "failed",
              }),
              type: "error",
              failure: {
                class: "usage_limit",
                message: "Quota exhausted",
                code: null,
                retryable: null,
                resetAt,
              },
            }),
          ],
        });
        return { threadId, runId, resume: true };
      });
    const key = "a".repeat(64);
    const live = yield* seed("live", "workflow:" + key, false);
    const stale = yield* seed("stale", "message:mcp:peer:thread-send:workflow%3A" + key, true);
    const cancelled = yield* seed("cancelled", "workflow:" + "b".repeat(64), true);
    const normal = yield* seed("normal", "ordinary", true);
    const chosen = yield* seed("chosen", "workflow:" + "c".repeat(64), false);
    const manual = yield* seed("manual", "workflow:" + "d".repeat(64), false);
    const manualRun = makeRun(manual.threadId, RunId.make("manual-again"), now, {
      ordinal: 3,
      status: "failed",
      completedAt: now,
      manualContinuationOfRunId: manual.runId,
    });
    yield* sink.write({
      events: [
        runEvent("manual-again", "run.created", manualRun, now),
        turnItemUpdatedEvent("manual-error", {
          ...makeDynamicToolItem(manual.threadId, TurnItemId.make("manual-error"), now, {
            runId: manualRun.id,
            status: "failed",
          }),
          type: "error",
          failure: {
            class: "usage_limit",
            message: "Limited again",
            code: null,
            retryable: null,
            resetAt,
          },
        }),
      ],
    });
    yield* threads.dispatch({
      type: "thread.metadata.update",
      threadId: chosen.threadId,
      commandId: CommandId.make("resume-by-hand"),
      limitRecovery: { runId: chosen.runId, resetAt, autoResume: true },
    });
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({ autoResumeLimitedThreads: false });
    assert.deepEqual(yield* threads.recoverWorkflowTurn(live), { status: "limited" });
    yield* settings.updateSettings({ autoResumeLimitedThreads: true });
    let sweep: Effect.Effect<void> = Effect.die("worker did not register");
    yield* Layer.build(
      UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
              Effect.gen(function* () {
                const context = yield* Effect.context<R>();
                sweep = work.pipe(Effect.provideContext(context), Effect.orDie);
              }),
          }),
        ),
      ),
    );
    const runs = (target: typeof live) =>
      threads.getThreadRecords(target.threadId, ["runs"]).pipe(Effect.map((p) => p.runs));
    yield* sweep;
    assert.isNull((yield* threads.getThreadShell(live.threadId))?.limitRecovery);
    assert.deepEqual(yield* threads.recoverWorkflowTurn(live), { status: "pending" });
    assert.isTrue((yield* threads.getThreadShell(live.threadId))?.limitRecovery?.autoResume);
    // A message-mode question can outlive the failed turn.
    yield* sink.write({
      events: [
        {
          id: EventId.make("event:cancelled:question"),
          type: "runtime-request.updated",
          threadId: cancelled.threadId,
          runId: cancelled.runId,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make("request:cancelled:question"),
            nodeId: NodeId.make("node:cancelled"),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        },
      ],
    });
    yield* threads.interruptThread({
      ...cancelled,
      projectId: ProjectId.make("project:cancelled"),
      commandId: CommandId.make("stop"),
      followRestart: true,
    });
    assert.isFalse((yield* threads.getThreadShell(cancelled.threadId))?.limitRecovery?.autoResume);
    yield* TestClock.adjust("1 minute");
    yield* sweep;
    assert.lengthOf(yield* runs(stale), 1);
    assert.lengthOf(yield* runs(live), 1);

    assert.deepEqual(yield* threads.recoverWorkflowTurn(cancelled), { status: "limited" });
    assert.deepEqual(yield* threads.recoverWorkflowTurn({ ...live, resume: false }), {
      status: "limited",
    });
    assert.deepEqual(yield* threads.recoverWorkflowTurn(live), { status: "pending" });
    assert.lengthOf(yield* runs(normal), 2);
    assert.lengthOf(yield* runs(chosen), 2);
    assert.lengthOf(yield* runs(manual), 3);
    const continued = (yield* runs(live))[1]!;
    assert.equal(continued.usageLimitContinuationOfRunId, live.runId);
    assert.deepEqual(yield* threads.recoverWorkflowTurn(live), {
      status: "continued",
      runId: continued.id,
    });
    yield* sweep;
    assert.lengthOf(yield* runs(live), 2);

    // A person's continuation can exhaust another quota window after doing more work.
    for (const count of [2, 3, 4]) {
      const current = (yield* runs(chosen)).at(-1)!;
      const at = yield* DateTime.now;
      const reset = DateTime.formatIso(DateTime.add(at, { minutes: 2 }));
      yield* settings.updateSettings({ autoResumeLimitedThreads: count !== 4 });
      yield* sink.write({
        events: [
          runEvent(
            "chosen-failed:" + count,
            "run.updated",
            { ...current, status: "failed", completedAt: at },
            at,
          ),
          turnItemUpdatedEvent("chosen-error:" + count, {
            ...makeDynamicToolItem(chosen.threadId, TurnItemId.make("item:chosen:" + count), at, {
              runId: current.id,
              status: "failed",
            }),
            nodeId: current.rootNodeId,
            type: "error",
            failure: {
              class: "usage_limit",
              message: "Limited again",
              code: null,
              retryable: null,
              resetAt: reset,
            },
          }),
        ],
      });
      yield* sweep;
      yield* TestClock.adjust("3 minutes");
      yield* sweep;
      yield* sweep;
      assert.lengthOf(yield* runs(chosen), count === 4 ? count : count + 1);
    }

    // Startup cancels an unsent copy and rotates the original recovery request.
    yield* Effect.flatMap(
      ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService,
      (service) => service.recover,
    ).pipe(Effect.provide(ProviderRuntimeRecoveryService.layer));
    assert.equal((yield* runs(live))[1]?.status, "cancelled");
    yield* sweep;
    assert.lengthOf(yield* runs(live), 2);
    assert.deepEqual(yield* threads.recoverWorkflowTurn(live), { status: "pending" });
    const replacement = (yield* runs(live))[2]!;
    assert.equal(replacement.usageLimitContinuationOfRunId, live.runId);
    assert.deepEqual(yield* threads.recoverWorkflowTurn(live), {
      status: "continued",
      runId: replacement.id,
    });
    yield* sweep;
    assert.lengthOf(yield* runs(live), 3);
    const stop = yield* threads.interruptThread({
      ...live,
      projectId: ProjectId.make("project:live"),
      commandId: CommandId.make("stop-replacement"),
      followRestart: true,
    });
    assert(stop.type === "interrupt_requested");
    assert.equal(stop.run.id, replacement.id);
    assert.equal((yield* runs(live))[2]?.status, "interrupted");
  }).pipe(
    Effect.provide(
      McpToolkitSupport.makeMcpTestBaseLayer({
        settings: { autoResumeLimitedThreads: true },
        adapterRegistry: ProviderAdapterRegistry.layerSingle(
          McpToolkitSupport.makeScriptedProviderAdapter({
            instanceId: ProviderInstanceId.make("codex"),
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
            capabilities: CodexProviderCapabilities,
            cwd: process.cwd(),
            turns: [],
          }),
        ),
      }),
    ),
  ),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it.effect.each([
    { cancel: "after its limit", cancelStatus: "failed", resumed: false },
    { cancel: "as its limit lands", cancelStatus: "cancel_requested", resumed: false },
    { cancel: "never", cancelStatus: null, resumed: true },
  ] as const)(
    "a delegated child whose task is cancelled $cancel resumes at the reset: $resumed",
    ({ cancel, cancelStatus, resumed }) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection = { instanceId, model: "claude-test" };
        const cwd = yield* checkpointWorkspace("task-cancel-usage-limit");
        let limitInFlight: Effect.Effect<void> = Effect.void;
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
          onInterrupt: () => Effect.suspend(() => limitInFlight),
        });
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-task-cancel-usage-limit-",
          name: "task-cancel-usage-limit",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
          settings: { autoResumeLimitedThreads: true },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:task-cancel-limit"),
            "Task Cancel Limit",
          ),
        });
        const layerTest = Layer.merge(
          OrchestratorMcpService.layer,
          UsageLimitRecoveryWorker.layer.pipe(
            Layer.provide(
              Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                  Effect.gen(function* () {
                    const context = yield* Effect.context<R>();
                    sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                  }),
              }),
            ),
          ),
        ).pipe(Layer.provideMerge(base));

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const parentThreadId = ThreadId.make("thread:task-cancel-limit-parent");
          // Read the cursor before forking: `streamDomainEvents` reads it only once the fiber
          // runs, so an event committed in between would be missed and the join would hang.
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            eventSink
              .latestSequence()
              .pipe(
                Effect.flatMap((afterSequence) =>
                  orchestrator
                    .streamDomainEventsFrom(afterSequence)
                    .pipe(
                      Stream.filter(predicate),
                      Stream.take(1),
                      Stream.runDrain,
                      Effect.forkScoped,
                    ),
                ),
              );
          const turnRunning = () =>
            watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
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
          const delegation = {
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
          } as const;
          yield* orchestrator.dispatch(delegation);
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;
          const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
          const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
            .providerTurns[0]!;
          const sweep = Effect.andThen(
            Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
            worker.drain(),
          );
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
          yield* sweep;
          if (cancel === "after its limit") cancelled = yield* cancelTask;
          if (cancel === "never") {
            const sibling = { ...delegation, commandId: CommandId.make("waiting-sibling") };
            yield* orchestrator.dispatch(sibling);
            const siblings = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
            const parked = yield* Deferred.make<void>();
            const start = yield* worker
              .runOnce({
                launchSlot: { capacity: 1, release: Deferred.succeed(parked, undefined) },
              })
              .pipe(Effect.forkScoped);
            yield* Deferred.await(parked);
            yield* TestClock.adjust("59 seconds");
            yield* orchestrator.dispatch(sibling);
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.map(
                (item) => item.id,
              ),
              siblings.map((item) => item.id),
            );
            assert.lengthOf(turns, 2);
            yield* service.cancelTask(scope, {
              taskId: siblings.find((item) => item.id !== task.id)!.id,
              clientRequestId: "cancel-waiting",
            });
            yield* Fiber.join(start);
            yield* TestClock.adjust("1 second");
            assert.lengthOf(turns, 2);
          }
          assert.equal(cancelled, cancelStatus);
          if (cancel !== "never") yield* TestClock.adjust("1 minute");
          yield* sweep;
          const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
          assert.deepEqual(
            childAfter.messages.flatMap((message) =>
              message.role === "user" ? [message.text] : [],
            ),
            resumed ? ["Review the change", "Continue where you left off."] : ["Review the change"],
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );
});
