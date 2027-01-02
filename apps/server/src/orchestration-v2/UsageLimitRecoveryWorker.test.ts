import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  EventId,
  NodeId,
  RuntimeRequestId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Subagent,
  WORKSPACE_MISSING_ERROR_CODE,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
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
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { TextGenerationError } from "@t3tools/contracts/git";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
  makeDynamicToolItem,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { applyUsageLimitsUpdate } from "@t3tools/provider-core/server/usageLimits";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import { resolveLimit, limitRecoveryCommand, snapshotRefusalProbe } from "./usageLimitRecovery.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadCheckpointService from "./ThreadCheckpointService.ts";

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
          ...(key === "ended" && {
            lineage: {
              parentThreadId: ThreadId.make("normal"),
              rootThreadId: ThreadId.make("normal"),
              relationshipToParent: "subagent" as const,
            },
          }),
          ...(key === "normal" || key === "upgraded" || key === "ended"
            ? {
                workflowRun: {
                  environmentId: EnvironmentId.make("here"),
                  runId: "previous",
                  workflow: "fix",
                  step: "write",
                },
              }
            : {}),
          limitRecovery: armed
            ? {
                runId,
                resetAt,
                autoResume: true,
                ...(key === "upgraded" && { requestId: CommandId.make("limit-arm:upgraded") }),
              }
            : null,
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
    // An arm written before `explicitResume` existed, under a wait that outlives the update.
    const upgraded = yield* seed("upgraded", "workflow:" + "e".repeat(64), true);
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
    // No sweep arms a step whose wait has ended, so nothing may wait for its resume.
    const ended = yield* seed("ended", "workflow:" + "f".repeat(64), false);
    yield* threads.dispatch({
      type: "thread.auto-settle",
      threadId: ended.threadId,
      commandId: CommandId.make("settle-ended"),
      snapshotAt: yield* DateTime.now,
    });
    assert.equal((yield* threads.getThreadShell(ended.threadId))?.settledOverride, "settled");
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
    assert.deepEqual(yield* threads.recoverWorkflowTurn(upgraded), { status: "pending" });
    assert.deepEqual(yield* threads.recoverWorkflowTurn(upgraded), { status: "pending" });
    assert.equal((yield* runs(upgraded))[1]?.usageLimitContinuationOfRunId, upgraded.runId);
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
      const reset = DateTime.formatIso(DateTime.add(at, { minutes: 20 }));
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
      yield* TestClock.adjust("21 minutes");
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
    lineage: {
      parentThreadId: null,
      rootThreadId: ThreadId.make("thread:limited"),
      relationshipToParent: null,
    },
  };
  return candidate;
};

function reading(
  time: number,
  usedPercent: number,
  weekly: number,
  short = weekly,
): ServerProvider {
  const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(time));
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1",
    status: "ready",
    auth: {
      status: "authenticated",
      email: "first@example.com",
      endpoint: "https://hub.example.com",
    },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt: DateTime.formatIso(DateTime.makeUnsafe(weekly)),
        },
        {
          id: "session",
          kind: "session",
          label: "Session",
          usedPercent,
          resetsAt: DateTime.formatIso(DateTime.makeUnsafe(short)),
        },
      ],
    },
  };
}

it.effect(
  "tracks both live windows headlessly and lifts only the limit snooze on early refill",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const now = yield* DateTime.now;
      const start = DateTime.toEpochMillis(now);
      const resetAt = DateTime.formatIso(DateTime.add(now, { days: 6 }));
      const manualUntil = DateTime.add(now, { days: 8 });
      const seed = (key: string) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make(key);
          const runId = RunId.make("run:" + key);
          const thread = makeThread(threadId, now, {
            snoozedUntil:
              key === "manual"
                ? manualUntil
                : key === "owned"
                  ? DateTime.makeUnsafe(resetAt)
                  : null,
            limitRecovery:
              key === "undated"
                ? null
                : { runId, resetAt, autoResume: key !== "cancelled", snooze: key === "owned" },
          });
          const run = makeRun(threadId, runId, now, {
            ordinal: 2,
            status: "failed",
            completedAt: now,
            userMessageId: MessageId.make("message:" + key),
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
                  resetAt: key === "undated" ? null : resetAt,
                },
              }),
            ],
          });
          return { threadId, runId, resume: true };
        });

      const owned = yield* seed("owned");
      const manual = yield* seed("manual");
      const undated = yield* seed("undated");
      const cancelled = yield* seed("cancelled");
      const registry = yield* ProviderRegistry.ProviderRegistry.pipe(
        Effect.provide(ProviderRegistry.layerEmpty),
      );
      let provider = reading(start, 0, start + HOUR_MS);
      const updates = yield* Queue.unbounded<readonly ServerProvider[]>();
      const hubUpdates = yield* Queue.unbounded<readonly UsageLimitSourceSnapshot[]>();
      let hubs: readonly UsageLimitSourceSnapshot[] = [];
      const origin = "https://hub.example.com";
      const hubPolls = yield* Queue.unbounded<ReadonlySet<string>>();
      const polls = yield* Queue.unbounded<ProviderInstanceId | undefined>();
      let sweep: Effect.Effect<void> = Effect.die("worker did not register");
      yield* Layer.build(
        UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(UsageLimitSources.UsageLimitSources, {
                current: Effect.sync(() => hubs),
                streamChanges: Stream.fromQueue(hubUpdates),
                refresh: Effect.die("unrelated sources"),
                refreshHubs: (origins) => Queue.offer(hubPolls, origins).pipe(Effect.asVoid),
                consumeResetCredit: () => Effect.die("unused"),
              }),
              Layer.succeed(BackgroundPolicy.BackgroundPolicy, {
                shouldRunHostWork: Effect.succeed(true),
                shouldRunScopeWork: () => Effect.succeed(false),
                shouldRunOpportunisticWork: Effect.succeed(false),
                snapshot: Effect.die("unused"),
                reportClientActivity: () => Effect.void,
                removeRpcClient: () => Effect.void,
              }),
              Layer.succeed(ProviderRegistry.ProviderRegistry, {
                ...registry,
                getProviders: Effect.sync(() => [provider]),
                streamChanges: Stream.fromQueue(updates),
                refreshUsageLimits: (id) => Queue.offer(polls, id).pipe(Effect.asVoid),
              }),
              Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
                  Effect.gen(function* () {
                    const context = yield* Effect.context<R>();
                    sweep = work.pipe(Effect.provideContext(context), Effect.orDie);
                  }),
              }),
            ),
          ),
        ),
      );

      const shell = (target: typeof owned) => threads.getThreadShell(target.threadId);
      const runs = (target: typeof owned) =>
        threads.getThreadRecords(target.threadId, ["runs"]).pipe(Effect.map((p) => p.runs));
      const publish = (next: ServerProvider) =>
        Effect.gen(function* () {
          provider = next;
          yield* Queue.offer(updates, [provider]);
          yield* TestClock.adjust(1);
          yield* sweep;
        });
      yield* sweep;
      assert.equal(yield* Queue.take(polls), provider.instanceId);
      assert.equal((yield* shell(owned))?.limitRecovery?.resetAt, resetAt);
      assert.equal((yield* shell(undated))?.limitRecovery?.live, "waiting");
      yield* TestClock.adjust("5 minutes");
      yield* sweep;
      assert.equal(yield* Queue.take(polls), provider.instanceId);
      assert.lengthOf(yield* runs(owned), 1);
      for (const hours of [48, 96]) {
        const at = start + hours * HOUR_MS;
        yield* publish(reading(yield* Clock.currentTimeMillis, 100, at, start + HOUR_MS));
        const projected = yield* shell(owned);
        assert.equal(
          projected?.limitRecovery?.resetAt,
          DateTime.formatIso(DateTime.makeUnsafe(at)),
        );
        assert.equal(projected?.usageLimitResetAt, DateTime.formatIso(DateTime.makeUnsafe(at)));
        assert.deepEqual(projected?.snoozedUntil, DateTime.makeUnsafe(at));
        assert.deepEqual((yield* shell(manual))?.snoozedUntil, manualUntil);
        assert.isFalse((yield* shell(cancelled))?.limitRecovery?.autoResume);
      }
      const hubReading = (used: number) => {
        const snapshot = reading(start + 1000, used, start + 96 * HOUR_MS);
        return [
          {
            id: UsageLimitSourceId.make("hub"),
            kind: "cliproxy" as const,
            origin,
            label: "Hub",
            checkedAt: snapshot.checkedAt,
            accounts: [{ id: "one", driver: provider.driver, usageLimits: snapshot.usageLimits! }],
          },
        ];
      };
      hubs = hubReading(100);
      yield* publish(provider);
      yield* TestClock.adjust("5 minutes");
      yield* sweep;
      assert.deepEqual(yield* Queue.take(hubPolls), new Set([origin]));
      hubs = hubReading(0);
      yield* Queue.offer(hubUpdates, hubs);
      yield* TestClock.adjust(1);
      yield* sweep;
      assert.isNull((yield* shell(owned))?.snoozedUntil);
      assert.deepEqual((yield* shell(manual))?.snoozedUntil, manualUntil);
      assert.equal((yield* shell(cancelled))?.limitRecovery?.live, "cleared");
      yield* sweep;
      assert.lengthOf(yield* runs(owned), 2);
      assert.lengthOf(yield* runs(undated), 2);
      assert.lengthOf(yield* runs(cancelled), 1);
      assert.lengthOf(yield* runs(manual), 1);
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

it("requires a fresh full reading, and caps refused continuations until the limit or login changes", () => {
  const thread = {
    ...failedThread(HOUR_MS, -3 * HOUR_MS),
    latestRunModel: "gpt-5.4",
    failedProvider: "codex",
  };
  const fresh = reading(nowMs, 0, nowMs + HOUR_MS);
  assert.equal(
    resolveLimit(thread, undefined, [], nowMs).usageLimitResetAt,
    thread.usageLimitResetAt,
  );
  assert.equal(
    resolveLimit(
      thread,
      { ...fresh, usageLimits: { ...fresh.usageLimits!, stale: { since: fresh.checkedAt } } },
      [],
      nowMs,
    ).live,
    undefined,
  );
  const old = {
    ...thread,
    latestRunCompletedAt: DateTime.makeUnsafe(nowMs - 49 * HOUR_MS),
    limitRecovery: {
      runId: thread.latestRunId!,
      resetAt: thread.usageLimitResetAt!,
      autoResume: true,
    },
  };
  assert.equal(resolveLimit(old, fresh, [], nowMs).live, "cleared");
  const refused = { ...thread, usageLimitResetAt: null, continuation: true, refusals: 4 };
  assert.equal(resolveLimit({ ...refused, refusals: 1 }, fresh, [], nowMs).live, "retry");
  assert.equal(resolveLimit(refused, fresh, [], nowMs).live, "waiting");
  assert.equal(resolveLimit(refused, fresh, [], nowMs, nowMs).live, "cleared");
  assert.equal(
    resolveLimit(
      {
        ...refused,
        limitRecovery: {
          runId: thread.latestRunId!,
          autoResume: true,
          resetAt: thread.usageLimitResetAt!,
          live: "blocked",
        },
      },
      fresh,
      [],
      nowMs,
    ).live,
    "cleared",
  );

  // A refused thread stuck in waiting wakes when an applicable window rolls over or refills.
  const waitingRefused = {
    ...refused,
    latestRunModel: "gemini-4-neon",
    failedProvider: "antigravity_firmowy",
    usageLimitResetAt: null,
    limitRecovery: {
      runId: thread.latestRunId!,
      autoResume: true,
      resetAt: DateTime.formatIso(thread.latestRunCompletedAt!),
      live: "waiting" as const,
    },
  };
  const stoppedMs = DateTime.toEpochMillis(thread.latestRunCompletedAt!);
  const agyReading = (
    checkedAtMs: number,
    usedPercent: number,
    resetsAtMs: number,
    windowDurationMins?: number,
  ): ServerProvider => ({
    ...fresh,
    instanceId: ProviderInstanceId.make("antigravity_firmowy"),
    driver: ProviderDriverKind.make("antigravity"),
    auth: { status: "authenticated", email: "work@example.com" },
    checkedAt: DateTime.formatIso(DateTime.makeUnsafe(checkedAtMs)),
    usageLimits: {
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(checkedAtMs)),
      windows: [
        {
          id: "gemini-5h",
          kind: "session",
          label: "Session",
          usedPercent,
          resetsAt: DateTime.formatIso(DateTime.makeUnsafe(resetsAtMs)),
          ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
        },
      ],
    },
  });
  const unchanged = agyReading(stoppedMs + 60_000, 98, stoppedMs + 4 * HOUR_MS, 300);
  assert.equal(resolveLimit(waitingRefused, unchanged, [], nowMs).live, "waiting");
  const baseline = snapshotRefusalProbe(unchanged, [], "gemini-4-neon", stoppedMs);
  assert.isDefined(baseline);
  // Same reading at a later poll stays waiting.
  const stillUnchanged = agyReading(stoppedMs + 10 * 60_000, 98, stoppedMs + 4 * HOUR_MS, 300);
  assert.equal(
    resolveLimit(waitingRefused, stillUnchanged, [], nowMs, 0, baseline).live,
    "waiting",
  );
  // Baseline detects an early refill even without windowDurationMins.
  const refilled = agyReading(stoppedMs + 15 * 60_000, 4, stoppedMs + 4 * HOUR_MS);
  assert.equal(resolveLimit(waitingRefused, refilled, [], nowMs, 0, baseline).live, "cleared");
  // Pre-failure baseline still catches a refill when the first post-failure probe is after reset.
  const preFailure = agyReading(stoppedMs - 60_000, 95, stoppedMs + 4 * HOUR_MS);
  const preBaseline = snapshotRefusalProbe(preFailure, [], "gemini-4-neon", stoppedMs);
  assert.isDefined(preBaseline);
  assert.equal(resolveLimit(waitingRefused, refilled, [], nowMs, 0, preBaseline).live, "cleared");
  // Stateless window rollover (new 5h window started after failure) wakes even without a baseline.
  const rolledOver = agyReading(stoppedMs + 6 * HOUR_MS, 4, stoppedMs + 10 * HOUR_MS, 300);
  assert.equal(
    resolveLimit(waitingRefused, rolledOver, [], stoppedMs + 6 * HOUR_MS).live,
    "cleared",
  );
  // Untouched post-reset bucket (0% used, no resetsAt) wakes once a full window duration has elapsed.
  const untouchedBucket = (checkedAtMs: number): ServerProvider => ({
    ...fresh,
    instanceId: ProviderInstanceId.make("antigravity_firmowy"),
    driver: ProviderDriverKind.make("antigravity"),
    auth: { status: "authenticated", email: "work@example.com" },
    checkedAt: DateTime.formatIso(DateTime.makeUnsafe(checkedAtMs)),
    usageLimits: {
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(checkedAtMs)),
      windows: [
        {
          id: "gemini-5h",
          kind: "session",
          label: "Session",
          usedPercent: 0,
          windowDurationMins: 300,
        },
      ],
    },
  });
  assert.equal(
    resolveLimit(waitingRefused, untouchedBucket(stoppedMs + HOUR_MS), [], stoppedMs + HOUR_MS)
      .live,
    "waiting",
  );
  assert.equal(
    resolveLimit(
      waitingRefused,
      untouchedBucket(stoppedMs + 5 * HOUR_MS),
      [],
      stoppedMs + 5 * HOUR_MS,
    ).live,
    "cleared",
  );
});

it("keeps a confirmed deadline until a newer full reading replaces it", () => {
  const stoppedMs = nowMs - 2 * HOUR_MS;
  const confirmedAt = DateTime.formatIso(DateTime.makeUnsafe(stoppedMs + 48 * HOUR_MS));
  const armed = (live: "blocked" | "cleared" | "waiting") => ({
    ...failedThread(2 * HOUR_MS, HOUR_MS),
    providerInstanceId: ProviderInstanceId.make("codex"),
    latestRunModel: "gpt-5.4",
    failedProvider: "codex",
    limitRecovery: {
      runId: RunId.make("run:limited"),
      resetAt: confirmedAt,
      autoResume: true,
      live,
    },
  });
  const full = reading(stoppedMs + HOUR_MS, 100, stoppedMs + 48 * HOUR_MS);
  const preFailure = reading(stoppedMs - HOUR_MS, 0, stoppedMs + HOUR_MS);
  const limits = preFailure.usageLimits!;
  const partial = {
    ...preFailure,
    usageLimits: applyUsageLimitsUpdate({
      previous: limits,
      update: { windows: [{ ...limits.windows[0]!, usedPercent: 3 }] },
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
    })!,
  };
  const unreadable: ReadonlyArray<ServerProvider | undefined> = [
    undefined,
    preFailure,
    partial,
    { ...full, usageLimits: { ...full.usageLimits!, stale: { since: full.checkedAt } } },
    {
      ...full,
      usageLimits: {
        checkedAt: full.checkedAt,
        windows: [],
        unavailable: { reason: "probeFailed" },
      },
    },
  ];
  for (const provider of unreadable) {
    const blocked = resolveLimit(armed("blocked"), provider, [], nowMs);
    assert.equal(blocked.live, "blocked");
    assert.equal(blocked.usageLimitResetAt, confirmedAt);
    assert.isNull(limitRecoveryCommand(blocked, true, nowMs));
    assert.equal(resolveLimit(armed("cleared"), provider, [], nowMs).live, "cleared");
    // An undated wait yields to the failure's own reset, unless the provider keeps refusing.
    const undated = resolveLimit(armed("waiting"), provider, [], nowMs);
    assert.isUndefined(undated.live);
    assert.equal(undated.usageLimitResetAt, armed("waiting").usageLimitResetAt);
    const parked = { ...armed("waiting"), refusals: 4 };
    assert.equal(resolveLimit(parked, provider, [], nowMs).live, "waiting");
  }
  const refilled = reading(nowMs, 0, nowMs + 48 * HOUR_MS);
  assert.equal(resolveLimit(armed("blocked"), refilled, [], nowMs).live, "cleared");

  // A tick on one window does not hide the full reading behind it.
  const ticked = {
    ...full,
    usageLimits: applyUsageLimitsUpdate({
      previous: full.usageLimits,
      update: { windows: [{ ...full.usageLimits!.windows[0]!, usedPercent: 3 }] },
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
    })!,
  };
  const behindTick = resolveLimit({ ...armed("blocked"), limitRecovery: null }, ticked, [], nowMs);
  assert.equal(behindTick.live, "blocked");
  assert.equal(behindTick.usageLimitResetAt, confirmedAt);
});

it("holds a refused continuation until the reset its refusal named", () => {
  const resetMs = nowMs + 3 * HOUR_MS;
  const refused = {
    ...failedThread(60_000, -3 * HOUR_MS),
    latestRunModel: "gpt-5.4",
    failedProvider: "codex",
    continuation: true,
    refusals: 0,
  };
  const available = (at: number, used = 99) => reading(at, used, nowMs + 48 * HOUR_MS);
  const held = resolveLimit(refused, available(nowMs), [], nowMs);
  assert.isUndefined(held.live);
  assert.equal(Date.parse(held.usageLimitResetAt!), resetMs);
  assert.equal(resolveLimit(refused, available(resetMs + 1), [], resetMs + 1).live, "cleared");
  // A refill since the refusal, or another login, still wakes it early.
  const baseline = snapshotRefusalProbe(available(nowMs), [], "gpt-5.4");
  const refill = available(nowMs + HOUR_MS, 0);
  assert.equal(resolveLimit(refused, refill, [], nowMs + HOUR_MS, 0, baseline).live, "cleared");
  assert.equal(resolveLimit(refused, available(nowMs), [], nowMs, nowMs).live, "cleared");
});

it("ignores reset jitter and sliding idle windows while a refusal's own reset holds", () => {
  const refused = {
    ...failedThread(60_000, -3 * HOUR_MS),
    latestRunModel: "gpt-5.4",
    failedProvider: "codex",
    continuation: true,
    refusals: 0,
  };
  const session = (at: number, used: number, resetsAtMs: number) => {
    const provider = reading(at, used, resetsAtMs);
    const [window] = provider.usageLimits!.windows;
    return {
      ...provider,
      usageLimits: {
        ...provider.usageLimits!,
        windows: [{ ...window!, windowDurationMins: 300 }],
      },
    };
  };
  const later = nowMs + 5 * 60_000;
  const live = (before: ServerProvider, after: ServerProvider) =>
    resolveLimit(refused, after, [], later, 0, snapshotRefusalProbe(before, [], "gpt-5.4")).live;
  const reset = nowMs + 4 * HOUR_MS;
  assert.isUndefined(live(session(nowMs, 90, reset), session(later, 90, reset + 900)));
  assert.isUndefined(
    live(session(nowMs, 0, nowMs + 5 * HOUR_MS), session(later, 0, later + 5 * HOUR_MS)),
  );
  assert.equal(live(session(nowMs, 90, reset), session(later, 0, later + 5 * HOUR_MS)), "cleared");
});

it.effect("counts refusals that name a reset within the backoff, but not longer ones", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("short-resets");
    yield* sink.write({
      events: [threadCreatedEvent("create:short-resets", makeThread(threadId, now, {}))],
    });
    const refuse = Effect.fnUntraced(function* (ordinal: number, resetSeconds: number) {
      const at = DateTime.add(now, { minutes: ordinal });
      const runId = RunId.make(`run:short-resets:${ordinal}`);
      yield* sink.write({
        events: [
          runEvent(
            `run:short-resets:${ordinal}`,
            "run.created",
            makeRun(threadId, runId, at, {
              ordinal,
              status: "failed",
              completedAt: at,
              userMessageId: MessageId.make(`message:short-resets:${ordinal}`),
              ...(ordinal > 1 && {
                usageLimitContinuationOfRunId: RunId.make(`run:short-resets:${ordinal - 1}`),
              }),
            }),
            at,
          ),
          turnItemUpdatedEvent(`error:short-resets:${ordinal}`, {
            ...makeDynamicToolItem(threadId, TurnItemId.make(`short-resets:${ordinal}`), at, {
              runId,
              status: "failed",
            }),
            type: "error",
            failure: {
              class: "usage_limit",
              message: "Rate limited",
              code: null,
              retryable: null,
              resetAt: DateTime.formatIso(DateTime.add(at, { seconds: resetSeconds })),
            },
          }),
        ],
      });
      const [row] = yield* store.getLimitRecoveryCandidates({
        threadId,
        now: at,
        autoResume: true,
        snooze: false,
        trackLive: true,
      });
      const atMs = DateTime.toEpochMillis(at);
      const available = {
        ...reading(atMs + 1000, 50, atMs + 48 * HOUR_MS),
        instanceId: row!.providerInstanceId,
      };
      const checkedAt = available.checkedAt;
      const outcome = (provider: ServerProvider | undefined, live?: "retry" | "waiting") => {
        const limitRecovery = live && { runId, resetAt: checkedAt, autoResume: true, live };
        const thread = { ...row!, limitRecovery: limitRecovery ?? null };
        const resolved = resolveLimit(thread, provider, [], atMs + 1000);
        const waitMs = resolved.usageLimitResetAt && Date.parse(resolved.usageLimitResetAt) - atMs;
        return [row!.refusals, resolved.live, waitMs];
      };
      const expected = outcome(available);
      if (!row!.continuation) return expected;
      const armed = expected[1] === "retry" || expected[1] === "waiting" ? expected[1] : undefined;
      // The cap must not depend on a reading newer than the refusal.
      for (const provider of [
        {
          ...available,
          usageLimits: { ...available.usageLimits!, stale: { since: checkedAt } },
        },
        { ...available, ...reading(atMs - 1000, 50, atMs + 48 * HOUR_MS) },
      ]) {
        assert.deepEqual(outcome(provider), expected);
        assert.deepEqual(outcome(provider, armed), expected);
      }
      // Without readings no refill can end the wait, so the last step gives up instead.
      const unprobed = armed === "waiting" ? [row!.refusals, undefined, null] : expected;
      for (const provider of [
        undefined,
        { ...available, usageLimits: undefined },
        {
          ...available,
          usageLimits: { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } },
        },
      ])
        assert.deepEqual(outcome(provider), unprobed);
      return expected;
    });
    yield* refuse(1, 5);
    assert.deepEqual(yield* refuse(2, 5), [1, "retry", 2 * 60_000]);
    assert.deepEqual(yield* refuse(3, 600), [2, "retry", 10 * 60_000]);
    assert.deepEqual(yield* refuse(4, 5), [3, "retry", 15 * 60_000]);
    assert.deepEqual(yield* refuse(5, 5), [4, "waiting", null]);
    assert.deepEqual(yield* refuse(6, 3 * 3600), [0, undefined, 3 * HOUR_MS]);
    assert.deepEqual(yield* refuse(7, 5), [1, "retry", 2 * 60_000]);
  }).pipe(Effect.provide(McpToolkitSupport.makeMcpTestBaseLayer({}))),
);

it("probes undated usage_limit failures when externalUsage coexists with live windows, but not when external-only", () => {
  const undated = {
    ...failedThread(HOUR_MS, -3 * HOUR_MS),
    usageLimitResetAt: null,
    latestRunModel: "gpt-5.4",
    failedProvider: "codex",
  };
  const preFailure = reading(nowMs - 2 * HOUR_MS, 0, nowMs + HOUR_MS);
  const externalUsage = {
    label: "OpenCode Console",
    url: "https://console.example.com/usage",
  };
  const withWindows: ServerProvider = {
    ...preFailure,
    usageLimits: {
      ...preFailure.usageLimits!,
      externalUsage,
    },
  };
  const externalOnly: ServerProvider = {
    ...preFailure,
    usageLimits: {
      ...preFailure.usageLimits!,
      windows: [],
      externalUsage,
    },
  };
  assert.equal(resolveLimit(undated, withWindows, [], nowMs).live, "waiting");
  assert.equal(resolveLimit(undated, externalOnly, [], nowMs).live, undefined);
});

it.effect(
  "pinning a limit-snoozed thread clears limitRecovery.snooze so a live reset shift does not re-snooze it",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const now = yield* DateTime.now;
      const start = DateTime.toEpochMillis(now);
      const resetAt = DateTime.formatIso(DateTime.add(now, { days: 6 }));
      const threadId = ThreadId.make("pinned-limit-snooze");
      const runId = RunId.make("run:pinned-limit-snooze");

      yield* sink.write({
        events: [
          threadCreatedEvent(
            "create:pinned-limit-snooze",
            makeThread(threadId, now, {
              snoozedUntil: DateTime.makeUnsafe(resetAt),
              limitRecovery: { runId, resetAt, autoResume: true, snooze: true },
            }),
          ),
          runEvent(
            "run:pinned-limit-snooze",
            "run.created",
            makeRun(threadId, runId, now, {
              ordinal: 2,
              status: "failed",
              completedAt: now,
              userMessageId: MessageId.make("message:pinned-limit-snooze"),
            }),
            now,
          ),
          turnItemUpdatedEvent("error:pinned-limit-snooze", {
            ...makeDynamicToolItem(threadId, TurnItemId.make("item:pinned-limit-snooze"), now, {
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

      const registry = yield* ProviderRegistry.ProviderRegistry.pipe(
        Effect.provide(ProviderRegistry.layerEmpty),
      );
      let provider = reading(start, 0, start + HOUR_MS);
      const updates = yield* Queue.unbounded<readonly ServerProvider[]>();
      const hubUpdates = yield* Queue.unbounded<readonly UsageLimitSourceSnapshot[]>();
      let sweep: Effect.Effect<void> = Effect.die("worker did not register");
      yield* Layer.build(
        UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(UsageLimitSources.UsageLimitSources, {
                current: Effect.succeed([]),
                streamChanges: Stream.fromQueue(hubUpdates),
                refresh: Effect.die("unrelated sources"),
                refreshHubs: () => Effect.void,
                consumeResetCredit: () => Effect.die("unused"),
              }),
              Layer.succeed(BackgroundPolicy.BackgroundPolicy, {
                shouldRunHostWork: Effect.succeed(true),
                shouldRunScopeWork: () => Effect.succeed(false),
                shouldRunOpportunisticWork: Effect.succeed(false),
                snapshot: Effect.die("unused"),
                reportClientActivity: () => Effect.void,
                removeRpcClient: () => Effect.void,
              }),
              Layer.succeed(ProviderRegistry.ProviderRegistry, {
                ...registry,
                getProviders: Effect.sync(() => [provider]),
                streamChanges: Stream.fromQueue(updates),
                refreshUsageLimits: () => Effect.void,
              }),
              Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
                  Effect.gen(function* () {
                    const context = yield* Effect.context<R>();
                    sweep = work.pipe(Effect.provideContext(context), Effect.orDie);
                  }),
              }),
            ),
          ),
        ),
      );

      yield* orchestrator.dispatch({
        type: "thread.pin",
        commandId: CommandId.make("pin:pinned-limit-snooze"),
        threadId,
      });

      const afterPin = yield* threads.getThreadShell(threadId);
      assert.isNotNull(afterPin?.pinnedAt);
      assert.isNull(afterPin?.snoozedUntil);
      assert.isFalse(afterPin?.limitRecovery?.snooze);

      const shiftedAt = start + 48 * HOUR_MS;
      yield* TestClock.adjust(1);
      provider = reading(yield* Clock.currentTimeMillis, 100, shiftedAt, start + HOUR_MS);
      yield* Queue.offer(updates, [provider]);
      yield* TestClock.adjust(1);
      yield* sweep;

      const afterShift = yield* threads.getThreadShell(threadId);
      assert.equal(
        afterShift?.limitRecovery?.resetAt,
        DateTime.formatIso(DateTime.makeUnsafe(shiftedAt)),
      );
      assert.isFalse(afterShift?.limitRecovery?.snooze);
      assert.isNull(afterShift?.snoozedUntil);
    }).pipe(
      Effect.provide(
        McpToolkitSupport.makeMcpTestBaseLayer({
          settings: { autoResumeLimitedThreads: true, snoozeLimitedThreads: true },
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
    { cancel: "after its limit", cancelStatus: "failed", resume: "none" },
    { cancel: "as its limit lands", cancelStatus: "cancel_requested", resume: "none" },
    { cancel: "after a long limit", cancelStatus: "failed", resume: "none" },
    { cancel: "before a successful retry", cancelStatus: "failed", resume: "none" },
    { cancel: "never", cancelStatus: null, resume: "at reset" },
    { cancel: "never", cancelStatus: null, resume: "manual before reset" },
    { cancel: "never", cancelStatus: null, resume: "manual after workspace repair" },
  ] as const)(
    "delegated child quota recovery after restart or cancellation (cancel=$cancel, resume=$resume)",
    ({ cancel, cancelStatus, resume }) =>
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
          adapterRegistry: ProviderAdapterRegistry.layerSingle({
            ...adapter,
            openSession: (input) =>
              adapter
                .openSession(input)
                .pipe(Effect.map((session) => ({ ...session, isUsageLoginCurrent: () => true }))),
          }),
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
          const createParent = {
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
          } as const;
          yield* orchestrator.dispatch(createParent);
          const parentRunning = yield* turnRunning();
          const startParent = {
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Delegate a review",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          } as const;
          yield* orchestrator.dispatch(startParent);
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
          const sweep = Effect.suspend(() => sweeps.get("usage-limit-recovery")!);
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
          const resumed = resume === "at reset";
          const queued =
            cancel === "after its limit"
              ? yield* service.sendToThread(scope, {
                  threadId: childThreadId,
                  message: "Also check the logs",
                  mode: "queue",
                  clientRequestId: "queue-before-limit",
                })
              : undefined;
          const now = yield* DateTime.now;
          if (cancel === "after its limit") {
            // A linked caller may wait on a thread without a local parent. Its own
            // resume must keep that wait open until the user cancels it.
            const parentTurn = (yield* orchestrator.getThreadProjection(parentThreadId))
              .providerTurns[0]!;
            const ended = yield* watch(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === parentRun.id &&
                event.payload.status === "failed",
            );
            yield* Queue.offer(turns[0]!.events, {
              type: "turn.terminal",
              driver,
              providerThreadId: parentTurn.providerThreadId,
              providerTurnId: parentTurn.id,
              runOrdinal: turns[0]!.turn.runOrdinal,
              failureItemOrdinal: 1,
              status: "failed",
              threadDisposition: "reusable",
              failure: {
                class: "usage_limit",
                message: "Limit reached",
                resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 5 })),
                code: null,
                retryable: false,
              },
            });
            yield* Fiber.join(ended);
            yield* worker.drain();
          }
          const childFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === child.turn.runId &&
              event.payload.status === "failed",
          );
          const successfulRetry = cancel === "before a successful retry";
          const longLimit = cancel === "after a long limit" || successfulRetry;
          const resetAt = DateTime.formatIso(
            DateTime.add(now, longLimit ? { minutes: 10 } : { minutes: 1 }),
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
                  resetAt,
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
            if (resumed) {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("queue-follow-up"),
                threadId: childThreadId,
                messageId: MessageId.make("message:queue-follow-up"),
                text: "Check one more case",
                attachments: [],
                dispatchMode: { type: "queue_after_active" },
                notification: {
                  source: { kind: "subagent" },
                  outcome: "completed",
                  summary: "Done",
                  sourceRunId: child.turn.runId!,
                },
                createdBy: "agent",
                creationSource: "server",
              });
            }
            yield* hitLimit;
          }
          yield* Fiber.join(childFailed);
          yield* worker.drain();
          if (cancel === "never") {
            // The child's own wake waits for the reset; the task and a linked parent's wait do not.
            const status = yield* service.taskStatus(scope, task.id);
            assert.deepInclude(status, {
              status: "failed",
              workState: "result_available",
              hasPendingChildRuns: false,
            });
            for (const runId of [child.turn.runId, undefined]) {
              const waited = yield* service.waitForThread(scope, {
                threadId: childThreadId,
                ...(runId ? { runId } : {}),
                untilDelegatedWorkSettled: true,
                timeoutMs: 1_000,
              });
              assert.deepInclude(waited, { status: "failed", timedOut: false });
            }
          }
          yield* sweep;
          yield* worker.drain();
          if (cancel === "after its limit") {
            // Until its resume is called off, a limited child reports nothing to the parent.
            const resumeOf = (yield* orchestrator.getThreadProjection(childThreadId)).thread
              .limitRecovery!;
            const reported = yield* watch(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === parentRun.id &&
                event.payload.delegatedCompletion?.delivery != null,
            );
            yield* orchestrator.dispatch({
              type: "thread.metadata.update",
              threadId: childThreadId,
              commandId: CommandId.make("cancel-child-auto-resume"),
              limitRecovery: {
                runId: resumeOf.runId,
                resetAt: resumeOf.resetAt,
                autoResume: false,
              },
            });
            yield* Fiber.join(reported);
            const parent = yield* orchestrator.getThreadProjection(parentThreadId);
            const delivery = parent.runs[0]!.delegatedCompletion!.delivery!;
            yield* orchestrator.dispatch({
              ...startParent,
              commandId: CommandId.make("queue-delegated-result"),
              messageId: delivery.messageId,
              text: "Review finished",
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
              delegatedCompletion: {
                parentRunId: parentRun.id,
                generation: delivery.generation,
                taskIds: delivery.taskIds,
              },
            });
            const waiter = yield* service
              .waitForThread(
                { ...scope, thread: { ...scope.thread!, threadId: childThreadId } },
                {
                  threadId: parentThreadId,
                  runId: parentRun.id,
                  untilDelegatedWorkSettled: true,
                  timeoutMs: 1000,
                },
              )
              .pipe(Effect.forkScoped);
            yield* TestClock.adjust(0);
            assert.isUndefined(waiter.pollUnsafe());
            const { runId, resetAt } = parent.thread.limitRecovery!;
            yield* orchestrator.dispatch({
              type: "thread.metadata.update",
              threadId: parentThreadId,
              commandId: CommandId.make("cancel-parent-auto-resume"),
              limitRecovery: { runId, resetAt, autoResume: false },
            });
            // A timeout rereads the projection. The metadata change must wake this wait first.
            assert.deepInclude(yield* Fiber.join(waiter), { status: "failed", timedOut: false });
          }
          if (cancel === "after its limit" || longLimit) cancelled = yield* cancelTask;
          if (longLimit) {
            // Only a provider turn that actually used the limited model can reopen it.
            yield* TestClock.adjust(1);
            const threadId = ThreadId.make("foreground");
            yield* orchestrator.dispatch({
              ...createParent,
              threadId,
              commandId: CommandId.make("create-foreground"),
            });
            const running = yield* turnRunning();
            yield* orchestrator.dispatch({
              ...startParent,
              threadId,
              commandId: CommandId.make("start-foreground"),
              messageId: MessageId.make("foreground"),
            });
            yield* worker.drain();
            yield* Fiber.join(running);
            const foreground = turns.find((entry) => entry.turn.threadId === threadId)!;
            const root = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
            const done = yield* watch(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === foreground.turn.runId &&
                event.payload.status === "completed",
            );
            yield* Queue.offer(foreground.events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                ...root,
                status: "completed",
                completedAt: yield* DateTime.now,
                model: successfulRetry ? modelSelection.model : "rerouted-model",
                turnTokenUsage: {
                  usageStatus: "complete",
                  usageScope: "main_agent",
                  hasSubagents: false,
                  inputTokens: 12,
                  outputTokens: 4,
                },
                nativeTurnRef: { driver, nativeId: "native-foreground", strength: "strong" },
              },
            });
            yield* Queue.offer(foreground.events, {
              type: "turn.terminal",
              driver,
              providerThreadId: root.providerThreadId,
              providerTurnId: root.id,
              runOrdinal: foreground.turn.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
            yield* Fiber.join(done);
            yield* worker.drain();
            // Cancelling the snoozed task on its own does not refill its account.
            yield* orchestrator.dispatch({ ...delegation, commandId: CommandId.make("blocked") });
            const sibling = (yield* orchestrator.getThreadProjection(
              parentThreadId,
            )).subagents.find((item) => item.id !== task.id)!;
            const siblingThreadId = sibling.childThreadId!;
            const paused = yield* watch(
              (event) =>
                event.threadId === siblingThreadId &&
                event.type === "run.updated" &&
                event.payload.delegateQuotaResetAt !== undefined,
            );
            const start = yield* worker
              .runOnce({ launchSlot: { capacity: 1, release: Effect.void } })
              .pipe(Effect.forkScoped);
            if (!successfulRetry) {
              yield* Fiber.join(paused);
              const shell = yield* orchestrator.getThreadShell(siblingThreadId);
              assert.isTrue(shell?.delegateQuotaPaused);
              assert.equal(shell?.delegateQuotaResetAt, resetAt);
              assert.lengthOf(turns, 3);
              yield* TestClock.adjust("10 minutes");
            }
            yield* Fiber.join(start);
            const started = turns.find((entry) => entry.turn.threadId === siblingThreadId);
            assert.include(started?.turn.message.text ?? "", delegation.task);
          }
          if (resume === "manual before reset" || resume === "manual after workspace repair") {
            const summary = "Build finished with exit code 0";
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("finished-before-resume"),
                  type: "provider-thread.updated",
                  threadId: childThreadId,
                  occurredAt: now,
                  payload: {
                    ...child.turn.providerThread,
                    pendingBackgroundTasks: [
                      {
                        kind: "command",
                        taskId: "build",
                        awaited: true,
                        wakeRejectedByQuota: { status: "completed", summary },
                      },
                    ],
                  },
                },
              ],
            });
            yield* Effect.flatMap(
              ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService,
              (service) => service.reconcile("startup"),
            ).pipe(Effect.provide(ProviderRuntimeRecoveryService.layer));
            const resumeFrom = (source: RunId) =>
              orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`resume-before-reset:${source}`),
                threadId: childThreadId,
                messageId: MessageId.make(`resume-before-reset:${source}`),
                text: "",
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                manualContinuationOfRunId: source,
                createdBy: "user",
                creationSource: "web",
              });
            const retries = () =>
              turns.filter(({ turn }) => turn.threadId === childThreadId).slice(1);
            let source = child.turn.runId;
            if (resume === "manual after workspace repair") {
              const move = (worktreePath: string) =>
                orchestrator.dispatch({
                  type: "thread.metadata.update",
                  commandId: CommandId.make(`move:${worktreePath}`),
                  threadId: childThreadId,
                  worktreePath,
                });
              yield* move(`${cwd}/missing`);
              yield* resumeFrom(source);
              yield* worker.drain();
              const failed = yield* orchestrator.getThreadProjection(childThreadId);
              source = failed.runs.at(-1)!.id;
              const error = failed.turnItems.findLast(
                (item) => item.type === "error" && item.runId === source,
              );
              assert.equal(
                error?.type === "error" && error.failure.code,
                WORKSPACE_MISSING_ERROR_CODE,
              );
              assert.isEmpty(retries());
              yield* move(cwd);
            }
            yield* resumeFrom(source);
            yield* resumeFrom(source);
            yield* worker.drain();
            assert.lengthOf(retries(), 1);
            assert.lengthOf(retries()[0]!.turn.message.text.split(summary), 2);
            yield* TestClock.adjust("1 minute");
            yield* sweep;
            assert.lengthOf(retries(), 1);
            assert.lengthOf(
              (yield* orchestrator.getThreadProjection(childThreadId)).runs,
              resume === "manual after workspace repair" ? 3 : 2,
            );
            return;
          }
          if (cancel === "never") {
            const sibling = { ...delegation, commandId: CommandId.make("waiting-sibling") };
            yield* orchestrator.dispatch(sibling);
            const siblings = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
            const siblingThreadId = siblings.find((item) => item.id !== task.id)!.childThreadId!;
            const paused = yield* watch(
              (event) =>
                event.threadId === siblingThreadId &&
                event.type === "run.updated" &&
                event.payload.delegateQuotaResetAt !== undefined,
            );
            const parked = yield* Deferred.make<void>();
            const start = yield* worker
              .runOnce({
                launchSlot: { capacity: 1, release: Deferred.succeed(parked, undefined) },
              })
              .pipe(Effect.forkScoped);
            yield* Deferred.await(parked);
            yield* Fiber.join(paused);
            const shell = yield* orchestrator.getThreadShell(siblingThreadId);
            assert.isTrue(shell?.delegateQuotaPaused);
            assert.isNotNull(shell?.activeRunId);
            const siblingTaskId = siblings.find((item) => item.id !== task.id)!.id;
            const pausedTask = yield* service.taskStatus(scope, siblingTaskId);
            assert.isTrue(pausedTask.delegateQuotaPaused);
            assert.equal(pausedTask.delegateQuotaResetAt, shell?.delegateQuotaResetAt);
            assert.include(pausedTask.next ?? "", "Paused on provider usage limit until");
            const pausedRead = yield* service.readThread(scope, { threadId: siblingThreadId });
            assert.isTrue(pausedRead.thread.delegateQuotaPaused);
            assert.equal(pausedRead.thread.delegateQuotaResetAt, shell?.delegateQuotaResetAt);
            assert.equal(
              pausedRead.recentRuns[0]?.delegateQuotaResetAt,
              shell?.delegateQuotaResetAt,
            );
            const pausedList = yield* service.listThreads(scope, {
              allProjects: true,
              includeSubagents: true,
            });
            const pausedRow = pausedList.threads.find(
              (entry) => entry.threadId === siblingThreadId,
            );
            assert.isTrue(pausedRow?.delegateQuotaPaused);
            assert.equal(pausedRow?.delegateQuotaResetAt, shell?.delegateQuotaResetAt);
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
            assert.isNotTrue(
              (yield* orchestrator.getThreadShell(siblingThreadId))?.delegateQuotaPaused,
            );
            yield* worker.drain();
            // A provider wake must drain its own buffered result even during another child's hold.
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("wake-during-limit"),
              threadId: siblingThreadId,
              messageId: MessageId.make("wake-during-limit"),
              text: "Build finished",
              notification: {
                source: { kind: "command", commandCount: 1 },
                outcome: "completed",
                summary: "Build finished",
              },
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "provider",
            });
            const wake = yield* turnRunning();
            assert.isTrue(
              yield* worker.runOnce({
                lane: "turns",
                delegateFilter: "foreground",
                launchSlot: {
                  capacity: 1,
                  release: Effect.die("buffered wake took a launch slot"),
                },
              }),
            );
            yield* Fiber.join(wake);
            assert.equal(turns.at(-1)?.turn.message.messageId, "wake-during-limit");
            yield* TestClock.adjust("1 second");
            assert.lengthOf(turns, 3);
          }
          assert.equal(cancelled, cancelStatus);
          if (cancel !== "never") yield* TestClock.adjust("1 minute");
          yield* sweep;
          const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
          if (queued) {
            assert.equal(
              childAfter.runs.find((run) => run.id === queued.runId)?.status,
              "cancelled",
            );
            assert.isFalse(childAfter.thread.limitRecovery?.autoResume);
          }
          assert.deepEqual(
            childAfter.messages.flatMap((message) =>
              message.role === "user" ? [message.text] : [],
            ),
            resumed
              ? ["Review the change", "Continue where you left off.", "Check one more case"]
              : queued
                ? ["Review the change", "Also check the logs"]
                : ["Review the change"],
          );
          if (resumed) {
            const followUp = childAfter.runs.find(
              (run) => run.userMessageId === "message:queue-follow-up",
            );
            assert.equal(followUp?.status, "queued");
            assert.notEqual(followUp?.queueHeld, true);
            // Restart after the worker scheduled the resume but before the provider received it.
            const unsent = childAfter.runs.find(
              (run) => run.usageLimitContinuationOfRunId === child.turn.runId,
            )!;
            assert.equal(unsent.status, "starting");
            const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
            yield* recovery.reconcile("startup");
            yield* orchestrator.recoverDelegatedTasks;
            const parent = yield* orchestrator.getThreadProjection(parentThreadId);
            // The resume continues the open task, so losing one unsent attempt reports nothing.
            const held = parent.subagents.find((item) => item.id === task.id);
            assert.deepInclude(held, { status: "running", result: null });
            yield* sweep;
          }
          yield* worker.drain();
          assert.lengthOf(
            turns.filter((entry) => entry.turn.threadId === childThreadId),
            resumed ? 2 : 1,
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "a delegated run fails fast with usage_limit and wakes its parent when autoResumeLimitedThreads is off",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection = { instanceId, model: "claude-opus-5-6" };
        const cwd = yield* checkpointWorkspace("delegate-quota-fail-fast");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
        });
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-delegate-quota-fail-fast-",
          name: "delegate-quota-fail-fast",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
          settings: { autoResumeLimitedThreads: false },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:delegate-quota-fail-fast"),
            "Delegate Quota Fail Fast",
          ),
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const launches = yield* DelegateLaunches.DelegateLaunches;
          const eventSink = yield* EventSink.EventSinkV2;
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

          const parentThreadId = ThreadId.make("thread:delegate-quota-fail-fast-parent");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-parent"),
            threadId: parentThreadId,
            projectId: ProjectId.make("project:delegate-quota-fail-fast"),
            title: "Parent",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const parentRunning = yield* watch(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId === parentThreadId &&
              event.payload.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Delegate review",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);

          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          const now = yield* DateTime.now;
          const resetAt = DateTime.formatIso(DateTime.add(now, { hours: 39 }));
          yield* launches.observe(instanceId, {
            id: TurnItemId.make("known-quota-limit"),
            providerThreadId: ProviderThreadId.make("provider-thread:prior"),
            startedAt: now,
            updatedAt: now,
            status: "failed",
            failure: {
              class: "usage_limit",
              message: "Claude API rate limit reached.",
              code: "api_error_429",
              retryable: true,
              resetAt,
            },
          });

          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate-under-quota"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Review PR",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;

          const taskFailed = yield* watch(
            (event) =>
              event.type === "subagent.updated" &&
              event.threadId === parentThreadId &&
              event.payload.id === task.id &&
              event.payload.status === "failed",
          );
          yield* worker.runOnce({
            launchSlot: { capacity: 1, release: Effect.void },
          });
          yield* Fiber.join(taskFailed);

          const childShell = yield* orchestrator.getThreadShell(childThreadId);
          assert.equal(childShell?.status, "failed");
          assert.equal(childShell?.lastErrorClass, "usage_limit");
          assert.equal(childShell?.usageLimitResetAt, resetAt);
          assert.isUndefined(childShell?.delegateQuotaPaused);
          const parentSubagent = (yield* orchestrator.getThreadProjection(parentThreadId))
            .subagents[0]!;
          assert.equal(parentSubagent.status, "failed");
          assert.include(parentSubagent.result ?? "", resetAt);
          assert.lengthOf(turns, 1);
        }).pipe(Effect.provide(base));
      }),
  );
});

it.effect.each([
  "ready",
  "manual-rewind",
  "manual-rewind-stopped-at-baseline",
  "manual-rewind-stopped-before-adapter",
  "manual-rewind-after-oversized-prompt",
  "manual-rewind-after-live-task-overflow",
  "manual-rewind-after-refused-prompt",
  "manual-unreadable-attachment",
  "manual-dropped-interrupted",
  "manual-dropped-failed",
  "manual-dropped-after-stop",
  "manual-dropped-then-retry",
  "manual-dropped-ingestion-after-stop",
  "manual-dropped-stale-terminal",
  "manual-dropped-during-ingestion-failure",

  "manual-then-work-command",
  "manual-unknown-acceptance",
  "manual-then-compact",
  "manual-upgrade",

  "snoozed-retry",
  "manual-cancel",
  "second-limit",
  "human-history",
  "many-instructions",
  "late-task-overflow",
  "task-overflow",
  "warm-cache",
  "warm-workflow-cache",
  "warm-previous-turn",
  "warm-claude-alias",
  "warm-claude-1m",
  "cache-claude-alias-fallback",
  "cache-equal-to-reset",
  "cache-wrong-model",
  "cache-wrong-session",
  "cache-invalid-expiry",
  "cache-latest-expiry-unknown",
  "cache-warms-after-ready",
  "cache-warms-in-flight",
  "cold-retry",
  "same-instance",
  "restart-partial",
  "retry-partial",
  "exhausted-retries",
  "disabled",
  "invalid",
  "unavailable",
  "stale",
  "still-preparing",
  "replacement-refused",
] as const)(
  "a %s checkpoint preserves scheduled retry and uses only the original agent for the turn",
  (scenario) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make(`thread:checkpoint:${scenario}`);
      const projectId = ProjectId.make(`project:checkpoint:${scenario}`);
      const claudeModel =
        scenario === "warm-claude-1m"
          ? "claude-opus-5-5[1m]"
          : scenario === "warm-claude-alias" ||
              scenario === "cache-claude-alias-fallback" ||
              scenario === "cache-warms-after-ready"
            ? "opus"
            : undefined;
      const unreadableAttachment = scenario === "manual-unreadable-attachment";
      const driver = ProviderDriverKind.make(claudeModel ? "claudeAgent" : "codex");
      const instanceId = ProviderInstanceId.make(driver);
      const modelSelection = {
        instanceId,
        model: claudeModel ?? "gpt-5.4",
        ...(scenario === "retry-partial" ? { options: [{ id: "effort", value: "high" }] } : {}),
      };
      const auxiliary = {
        instanceId: ProviderInstanceId.make("checkpoint-model"),
        model: "test-writer",
      };
      const cwd = yield* checkpointWorkspace("thread-checkpoint");
      const oversizedFollowUp = scenario === "manual-rewind-after-oversized-prompt";
      const unknownAcceptance = scenario === "manual-unknown-acceptance";
      let refusedStarts = 0;
      const refusedFollowUp =
        scenario === "manual-rewind-after-refused-prompt" || unreadableAttachment;
      const newerOwnsSession = scenario === "manual-dropped-stale-terminal";
      const retryDroppedCheckpoint = scenario === "manual-dropped-then-retry";
      let preparingAfterDrop: Deferred.Deferred<Fiber.Fiber<unknown, unknown>> | undefined;
      const ingestionAfterStop = scenario === "manual-dropped-ingestion-after-stop";
      const stopSettled =
        scenario === "manual-dropped-after-stop" || newerOwnsSession || ingestionAfterStop;
      const ingestionFailure =
        scenario === "manual-dropped-during-ingestion-failure" || ingestionAfterStop;
      const droppedStatus =
        scenario === "manual-dropped-interrupted" || stopSettled || ingestionFailure
          ? "interrupted"
          : scenario === "manual-dropped-failed" || retryDroppedCheckpoint
            ? "failed"
            : undefined;
      const taskOverflowFollowUp = scenario === "manual-rewind-after-live-task-overflow";
      const stopAtBaseline = scenario === "manual-rewind-stopped-at-baseline";
      const stopBeforeAdapter = scenario === "manual-rewind-stopped-before-adapter";
      const stopBeforePrompt = stopAtBaseline || stopBeforeAdapter;
      let holdBeforePrompt = false;
      const preSendEntered = yield* Deferred.make<void>();
      const releasePreSend = yield* Deferred.make<void>();
      const rewindAfterCompaction =
        scenario === "manual-rewind" ||
        stopBeforePrompt ||
        oversizedFollowUp ||
        taskOverflowFollowUp ||
        refusedFollowUp ||
        droppedStatus !== undefined;
      const turns: McpToolkitSupport.ScriptedStartedTurn[] = [];
      const capabilities = claudeModel ? ClaudeProviderCapabilities : CodexProviderCapabilities;
      const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
        instanceId,
        driver,
        model: modelSelection.model,
        cwd,
        turns,
        capabilities: rewindAfterCompaction
          ? {
              ...capabilities,
              checkpointing: {
                ...capabilities.checkpointing,
                providerCanRollbackConversation: false,
              },
            }
          : capabilities,
      });
      let sweep: Effect.Effect<void> = Effect.void;
      const scheduler = Layer.succeed(Scheduler.Scheduler, {
        register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
          Effect.gen(function* () {
            const context = yield* Effect.context<R>();
            sweep = work.pipe(Effect.provideContext(context), Effect.orDie);
          }),
      });
      const firstItemId = TurnItemId.make("item:original-goal");
      const correctionId = TurnItemId.make("item:user-correction");
      const laterCorrection = TurnItemId.make("item:later-correction");
      const transcript = [
        "Fix the parser without changing the public format. Keep the existing branch and open a PR only.",
        "old output from parser.test.ts\n".repeat(2_000),
      ].join("\n");
      const earlyRule = "Leave the compatibility shim in place.";
      const middleRule = "Never normalize escaped separators.";
      const largeBriefRule = "Retain the original parser fixtures.";
      const instructionIds = ["early-rule", "middle-brief", "large-brief"].map((id) =>
        TurnItemId.make(`item:checkpoint-${id}`),
      );
      const prompts: string[] = [];
      const ordinaryMessageId = (index: number) =>
        MessageId.make(`00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
      const ordinaryItemId = (index: number) =>
        TurnItemId.make(`turn-item:message:${ordinaryMessageId(index)}`);
      const olderRule = "Leave compatibility mode enabled.";
      let lateTasks: ReadonlyArray<OrchestrationV2Subagent> = [];
      const manyInstructions = scenario === "many-instructions";
      const multiChunk = scenario === "restart-partial" || scenario === "retry-partial";
      const delegatedCondition =
        "Post both reviewers' conclusions before integration. Roll back the parser on failure.";
      const testResult = "Fault tests passed in 37s. Worker 19 might still be running.";
      const assertEvidence = (text: string, aliased = false) => {
        for (const [id, fact] of [
          ["delegated-brief", delegatedCondition],
          ["delegated-brief", "[Pasted text:"],
          ["fault-test", testResult],
          ["check-result", "Format checks passed in 28s."],
          ["scoped-decision", "acceptAlways"],
          ["scoped-decision", "Allow for this project only"],
          ["scoped-decision", "Fixture inspector"],
        ] as const) {
          const line = text
            .split("\n")
            .find((line) =>
              aliased
                ? line.includes(fact) && /"id":"c1s\d+"/.test(line)
                : line.includes(`"id":"${id}"`),
            );
          assert.include(line ?? "", fact);
          if (id === "delegated-brief") assert.include(line ?? "", '"author":"automated input"');
        }
      };
      const coldRetry = scenario === "cold-retry" || manyInstructions;
      const snoozedRetry = scenario === "snoozed-retry";
      const finishSnoozedCheckpoint = yield* Deferred.make<void>();
      const warmPrevious = scenario === "warm-previous-turn" || scenario === "warm-claude-alias";
      const warmCache =
        warmPrevious ||
        scenario === "warm-cache" ||
        scenario === "warm-workflow-cache" ||
        scenario === "warm-claude-1m";
      const resetMovesEarlier =
        scenario === "cache-warms-after-ready" || scenario === "cache-warms-in-flight";
      const warmAtRetry = warmCache || resetMovesEarlier;
      const preparesDuringWait =
        scenario === "cache-warms-in-flight" || scenario === "still-preparing";
      const rotatesForCacheTest =
        scenario === "cache-equal-to-reset" ||
        scenario === "cache-wrong-model" ||
        scenario === "cache-claude-alias-fallback" ||
        scenario === "cache-wrong-session" ||
        scenario === "cache-invalid-expiry" ||
        scenario === "cache-latest-expiry-unknown";
      let handoffReads = 0;
      const invoked = yield* Deferred.make<void>();
      const pausedInterrupted = yield* Deferred.make<void>();
      const manualInvoked = yield* Deferred.make<void>();
      const finishManual = yield* Deferred.make<void>();
      const secondChunkInvoked = yield* Deferred.make<void>();
      const manualInterrupted = yield* Deferred.make<void>();
      let updateChecksDuringStart: Effect.Effect<void> = Effect.void;
      let lostSession = false;
      const initiallyLoaded: Array<string | undefined> = [];
      const readyScenario =
        scenario === "ready" ||
        rewindAfterCompaction ||
        scenario === "manual-then-work-command" ||
        unknownAcceptance ||
        scenario === "manual-then-compact" ||
        scenario === "manual-upgrade" ||
        scenario === "manual-cancel" ||
        scenario === "second-limit" ||
        scenario === "human-history" ||
        coldRetry;
      const image = {
        type: "image",
        id: ChatAttachmentId.make("fixture-diagram"),
        name: "fixture-diagram.png",
        mimeType: "image/png",
        sizeBytes: 32,
      } as const;
      let calls = 0;
      const checkpointSettings = {
        autoResumeLimitedThreads: true,
        threadCompactionModelSelection:
          scenario === "disabled"
            ? null
            : scenario === "same-instance"
              ? modelSelection
              : auxiliary,
        textGenerators: {
          [auxiliary.instanceId]: {
            kind: "openaiCompatible" as const,
            baseUrl: "https://example.test/v1",
            apiKey: "",
            enabled: true,
          },
        },
      };
      const runtime = ProviderReplayHarness.layerWithRegistry(
        { name: "thread-checkpoint" },
        ProviderAdapterRegistry.layerSingle({
          ...adapter,
          openSession: (input) => {
            initiallyLoaded.push(input.initialNativeThreadId);
            return adapter.openSession(input).pipe(
              Effect.map((session) => ({
                ...session,
                events: !ingestionFailure
                  ? session.events
                  : session.events.pipe(
                      Stream.mapEffect((event) =>
                        event.type === "turn.terminal" && event.promptDropped
                          ? Effect.fail(
                              new ProviderAdapter.ProviderAdapterEventStreamError({
                                driver,
                                providerSessionId: input.providerSessionId,
                                cause: new Error(
                                  "Scripted failure after dropped provider-turn evidence",
                                ),
                              }),
                            )
                          : Effect.succeed(event),
                      ),
                    ),
                startTurn: (turn) =>
                  (refusedFollowUp || unknownAcceptance) &&
                  turn.message.messageId === "checkpoint-refused-follow-up"
                    ? Effect.sync(() => {
                        refusedStarts++;
                      }).pipe(
                        Effect.andThen(
                          Effect.fail(
                            unreadableAttachment
                              ? new ProviderAdapter.ProviderAdapterProtocolError({
                                  driver: ProviderDriverKind.make("cursor"),
                                  detail: "Failed to read attachment 'fixture-diagram'.",
                                  reason: "attachment_unreadable",
                                  payload: new Error("file missing"),
                                })
                              : new ProviderAdapter.ProviderAdapterTurnStartError({
                                  driver,
                                  threadId,
                                  runId: turn.runId,
                                  providerThreadId: turn.providerThread.id,
                                  ...(unknownAcceptance
                                    ? { cause: { _tag: "CodexAppServerUnresponsiveError" } }
                                    : { refusedBeforePrompt: true }),
                                }),
                          ),
                        ),
                      )
                    : session.startTurn(turn),
                rollbackThread: (input) => {
                  const ref = input.providerThread.nativeThreadRef;
                  if (ref === null)
                    return Effect.fail(
                      new ProviderAdapter.ProviderAdapterProtocolError({
                        driver,
                        detail: "missing native session id",
                      }),
                    );
                  if (
                    input.target.type === "provider_turn" &&
                    !turns.some(
                      ({ turn }) =>
                        turn.runOrdinal === input.target.appRunOrdinal &&
                        turn.providerThread.nativeThreadRef?.nativeId === ref.nativeId,
                    )
                  )
                    return Effect.fail(
                      new ProviderAdapter.ProviderAdapterProtocolError({
                        driver,
                        detail: "kept turn is missing from this native session",
                      }),
                    );
                  return Effect.succeed({
                    messages: [],
                    runtimeRequests: [],
                    providerThread: {
                      ...input.providerThread,
                      nativeThreadRef: { ...ref, nativeId: `rewound:${ref.nativeId}` },
                    },
                  });
                },
                resumeThread: (request) =>
                  lostSession
                    ? Effect.fail(
                        new ProviderAdapter.ProviderAdapterResumeThreadError({
                          driver,
                          providerSessionId: input.providerSessionId,
                          providerThreadId: request.providerThread.id,
                        }),
                      )
                    : session.resumeThread(request),
                ensureThread: (request) => {
                  if (!request.forceNewNativeThread)
                    return session.ensureThread(request).pipe(
                      Effect.map((thread) =>
                        turns.length === 0
                          ? thread
                          : {
                              ...thread,
                              id: request.existingProviderThread?.id ?? thread.id,
                              nativeThreadRef: {
                                driver,
                                nativeId: `reopened:${threadId}:${turns.length}`,
                                strength: "strong" as const,
                              },
                            },
                      ),
                    );
                  if (scenario === "replacement-refused")
                    return Effect.fail(
                      new ProviderAdapter.ProviderAdapterEnsureThreadError({
                        driver,
                        threadId,
                        cause: "fake replacement refused",
                      }),
                    );
                  return session.ensureThread(request).pipe(
                    Effect.tap(() => updateChecksDuringStart),
                    Effect.map((thread) => ({
                      ...thread,
                      nativeThreadRef: {
                        driver,
                        nativeId: `fresh:${threadId}:${turns.length}:${lostSession}`,
                        strength: "strong" as const,
                      },
                    })),
                  );
                },
              })),
            );
          },
        }),
        {
          runEffectWorker: false,
          settings: checkpointSettings,
          ...(stopAtBaseline
            ? {
                wrapCheckpointStore: (store) => ({
                  ...store,
                  hasCheckpointRef: (input) =>
                    Effect.suspend(() => {
                      if (!holdBeforePrompt) return store.hasCheckpointRef(input);
                      holdBeforePrompt = false;
                      return Deferred.succeed(preSendEntered, undefined).pipe(
                        Effect.andThen(Deferred.await(releasePreSend)),
                        Effect.andThen(store.hasCheckpointRef(input)),
                      );
                    }),
                }),
              }
            : {}),
          wrapProjectionStore: (store) => ({
            ...store,
            getHandoffItems: (...args) => {
              handoffReads++;
              const read = store.getHandoffItems(...args);
              const pending = preparingAfterDrop;
              return pending
                ? read.pipe(
                    Effect.tap(() =>
                      Effect.flatMap(Effect.fiber, (fiber) => Deferred.succeed(pending, fiber)),
                    ),
                  )
                : read;
            },
            ...(stopBeforeAdapter
              ? {
                  getRun: Effect.fnUntraced(function* (id: ThreadId, runId: RunId) {
                    const run = yield* store.getRun(id, runId);
                    if (!holdBeforePrompt || id !== threadId || run?.status !== "running")
                      return run;
                    const { contextHandoffs } = yield* store.getThreadRecords(id, [
                      "contextHandoffs",
                    ]);
                    const staged = contextHandoffs.some(
                      ({ delivery }) => delivery?.runId === run.id && delivery.status === "pending",
                    );
                    if (!staged) return run;
                    holdBeforePrompt = false;
                    yield* Deferred.succeed(preSendEntered, undefined);
                    yield* Deferred.await(releasePreSend);
                    return yield* store.getRun(id, runId);
                  }),
                }
              : {}),
            getThreadRecords: (id, fields, options) =>
              store
                .getThreadRecords(id, fields, options)
                .pipe(
                  Effect.map((records) =>
                    id === threadId &&
                    lateTasks.length > 0 &&
                    fields.length === 2 &&
                    fields.some((field) => field === "subagents") &&
                    fields.some((field) => field === "runs")
                      ? { ...records, subagents: lateTasks }
                      : records,
                  ),
                ),
          }),

          textGeneration: {
            generateThreadCheckpoint: ({ modelSelection: selected, prompt }) =>
              Effect.gen(function* () {
                calls++;
                const cite = (text: string) => {
                  const line = prompt
                    .split("\n")
                    .find((line) => line.startsWith('{"id":') && line.includes(text));
                  const source =
                    line?.match(/"id":"(c\d+s\d+)"/)?.[1] ??
                    prompt.match(/"sources":\["(c\d+s\d+)"/)?.[1];
                  assert.isDefined(source);
                  return source!;
                };
                assert.deepEqual(selected, auxiliary);
                if (manyInstructions) {
                  prompts.push(prompt);
                  return {
                    entries: [
                      {
                        section: "goal" as const,
                        text: "The parser tests now pass.",
                        sources: [cite("The parser tests now pass. Review")],
                      },
                    ],
                  };
                }
                if (scenario === "human-history") {
                  prompts.push(prompt);
                  const entries = [
                    {
                      section: "goal" as const,
                      text: "The parser tests now pass.",
                      sources: [cite("The parser tests now pass. Review")],
                    },
                  ];
                  for (const rule of [earlyRule, middleRule, largeBriefRule]) {
                    if (prompt.includes(rule))
                      entries.push({
                        section: "goal",
                        text: rule,
                        sources: [cite(rule)],
                      });
                  }
                  return { entries };
                }

                if (scenario === "exhausted-retries") {
                  yield* Deferred.succeed(invoked, undefined);
                  return yield* new TextGenerationError({
                    operation: "generateThreadCheckpoint",
                    detail: "Timed out",
                    retryable: true,
                  });
                }
                if (multiChunk && calls > 1) {
                  assert.include(
                    prompt,
                    "Preserve the format and review the diff before opening the PR.",
                  );
                  assert.notInclude(prompt, "old output from parser.test.ts");
                  assert.include(prompt, "Parser fix merged in change 817.");
                  assert.isBelow(
                    prompt.indexOf("Parser work in progress."),
                    prompt.indexOf("Parser fix merged"),
                  );
                  if (calls === 2) {
                    yield* Deferred.succeed(secondChunkInvoked, undefined);
                    if (scenario === "retry-partial")
                      return yield* new TextGenerationError({
                        operation: "generateThreadCheckpoint",
                        detail: "Temporarily offline",
                        retryable: true,
                      });
                    return yield* Effect.never;
                  }
                  return {
                    entries: [
                      {
                        section: "goal" as const,
                        text: "The parser tests now pass.",
                        sources: [cite("Fix the parser without")],
                      },
                    ],
                  };
                }
                if (calls === 2) {
                  if (scenario === "ready") {
                    yield* Deferred.succeed(manualInvoked, undefined);
                    yield* Deferred.await(finishManual);
                  }
                  if (scenario === "manual-cancel") {
                    yield* Deferred.succeed(manualInvoked, undefined);
                    return yield* Effect.never.pipe(
                      Effect.onInterrupt(() => Deferred.succeed(manualInterrupted, undefined)),
                    );
                  }
                  assert.include(
                    prompt,
                    "The parser tests now pass. Preserve the format and review the diff before opening the PR.",
                  );
                  assert.include(prompt, "Hold the PR until the documentation is ready.");
                  assert.notInclude(prompt, "old output from parser.test.ts");
                  return {
                    entries: [
                      {
                        section: "goal" as const,
                        text: "Tests passed. Hold the PR until the documentation is ready.",
                        sources: [cite("Fix the parser without"), cite("Hold the PR until")],
                      },
                    ],
                  };
                }
                assert.include(prompt, "Keep the existing branch and open a PR only.");
                assert.include(
                  prompt,
                  "The parser tests now pass. Review the diff before opening the PR.",
                );
                if (scenario === "ready") prompts.push(prompt);
                yield* Deferred.succeed(invoked, undefined);
                if (snoozedRetry)
                  yield* Deferred.await(finishSnoozedCheckpoint).pipe(
                    Effect.onInterrupt(() => Deferred.succeed(pausedInterrupted, undefined)),
                  );
                if (preparesDuringWait)
                  return yield* Effect.never.pipe(
                    Effect.onInterrupt(() => Deferred.succeed(pausedInterrupted, undefined)),
                  );
                if (scenario === "unavailable")
                  return yield* new TextGenerationError({
                    operation: "generateThreadCheckpoint",
                    detail: "The fake model is unavailable",
                  });
                return {
                  entries: [
                    {
                      section: "goal" as const,
                      text: "The parser tests now pass. Preserve the format and review the diff before opening the PR.",
                      sources:
                        scenario === "invalid"
                          ? ["invented"]
                          : [
                              cite("Fix the parser without"),
                              cite("The parser tests now pass. Review"),
                            ],
                    },
                  ],
                };
              }),
          },
        },
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const events = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* Layer.build(UsageLimitRecoveryWorker.layer.pipe(Layer.provide(scheduler)));
        const now = yield* DateTime.now;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("checkpoint-create"),
          threadId,
          projectId,
          title: "Continuity fixture",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "parser",
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const originalGoal =
          "Fix the parser without changing the public format. Keep the existing branch and open a PR only." +
          (scenario === "late-task-overflow"
            ? "a".repeat(3000) + " Do not publish. " + "b".repeat(5800)
            : "");
        const start = (id: string, messageId = MessageId.make(id)) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId,
            messageId,
            text: originalGoal,
            attachments:
              id === "checkpoint-start" &&
              (scenario === "second-limit" || scenario === "late-task-overflow")
                ? [image]
                : [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
        const observeTurn = (afterSequence: number, runId: RunId) =>
          Stream.runHead(
            orchestrator
              .streamDomainEventsFrom(afterSequence)
              .pipe(
                Stream.filter(
                  (event) =>
                    event.type === "provider-turn.updated" &&
                    event.runId === runId &&
                    event.payload.status === "running",
                ),
              ),
          );
        const finishTurn = Effect.fnUntraced(function* (
          started: McpToolkitSupport.ScriptedStartedTurn,
          afterSequence: number,
        ) {
          const { turn, events } = started;
          const observed = yield* observeTurn(afterSequence, turn.runId);
          assert(observed._tag === "Some" && observed.value.type === "provider-turn.updated");
          yield* Queue.offer(events, {
            type: "turn.terminal",
            driver,
            providerThreadId: observed.value.payload.providerThreadId,
            providerTurnId: observed.value.payload.id,
            runOrdinal: turn.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Stream.runHead(
            orchestrator
              .streamDomainEventsFrom(afterSequence)
              .pipe(
                Stream.filter(
                  (event) =>
                    event.type === "run.updated" &&
                    event.runId === turn.runId &&
                    event.payload.status === "completed",
                ),
              ),
          );
          yield* worker.drain();
        });
        const expires = (seconds: number) => DateTime.formatIso(DateTime.add(now, { seconds }));
        const fallback = scenario === "cache-claude-alias-fallback";
        const reportedModel = !claudeModel
          ? undefined
          : claudeModel.endsWith("[1m]") || fallback
            ? "claude-opus-5-5"
            : "claude-opus-5-6";
        const reported = reportedModel === undefined ? {} : { model: reportedModel };
        const usage = (expiry: string | undefined, updatedAt = now) => ({
          usedTokens: 140_000,
          maxTokens: 200_000,
          updatedAt: DateTime.formatIso(updatedAt),
          ...(expiry === undefined ? {} : { promptCacheExpiresAt: expiry }),
          ...(reportedModel === undefined
            ? {}
            : { promptCacheModel: fallback ? null : reportedModel }),
        });
        if (warmPrevious || scenario === "cache-latest-expiry-unknown") {
          const earlier = yield* start("checkpoint-earlier");
          yield* worker.drain();
          const prior = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
          const turn = yield* observeTurn(earlier.sequence, prior.id);
          assert(turn._tag === "Some" && turn.value.type === "provider-turn.updated");
          const earlierTurn = turns.shift();
          assert(earlierTurn);
          const queue = earlierTurn.events;
          yield* Queue.offer(queue, {
            type: "provider_turn.updated",
            driver,
            threadId,
            providerTurn: { ...turn.value.payload, ...reported, tokenUsage: usage(expires(120)) },
          });
          yield* Queue.offer(queue, {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.value.payload.providerThreadId,
            providerTurnId: turn.value.payload.id,
            runOrdinal: prior.ordinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Stream.runHead(
            orchestrator
              .streamDomainEventsFrom(earlier.sequence)
              .pipe(
                Stream.filter(
                  (event) =>
                    event.type === "run.updated" &&
                    event.runId === prior.id &&
                    event.payload.status === "completed",
                ),
              ),
          );
          yield* worker.drain();
        }
        const workflow = scenario === "warm-workflow-cache";
        const result = yield* start(
          "checkpoint-start",
          MessageId.make(workflow ? "workflow:" + "e".repeat(64) : "checkpoint-user"),
        );
        yield* worker.drain();
        assert.lengthOf(turns, 1);
        const old = turns[0]!.turn;
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const source = projection.runs.at(-1)!;
        const running = yield* observeTurn(result.sequence, source.id);
        assert(running._tag === "Some" && running.value.type === "provider-turn.updated");
        const providerTurn = running.value.payload;
        const resetAt = expires(snoozedRetry ? 20 : 60);
        if (
          (warmCache && !warmPrevious) ||
          resetMovesEarlier ||
          rotatesForCacheTest ||
          snoozedRetry ||
          scenario === "cold-retry"
        ) {
          const expiry =
            scenario === "cache-equal-to-reset"
              ? resetAt
              : snoozedRetry
                ? expires(70)
                : resetMovesEarlier || scenario === "cold-retry"
                  ? expires(30)
                  : scenario === "cache-invalid-expiry"
                    ? "2030-02-31T12:00:00Z"
                    : scenario === "cache-latest-expiry-unknown"
                      ? undefined
                      : expires(120);
          yield* Queue.offer(turns[0]!.events, {
            type: "provider_turn.updated",
            driver,
            threadId,
            providerTurn: {
              ...providerTurn,
              ...reported,
              tokenUsage: usage(expiry, yield* DateTime.now),
              ...(scenario === "cache-wrong-session"
                ? {
                    nativeThreadRef: {
                      driver,
                      nativeId: "another-session",
                      strength: "strong" as const,
                    },
                  }
                : {}),
              ...(scenario === "cache-wrong-model" ? { model: "another-model" } : {}),
            },
          });
        }
        const base = {
          threadId,
          runId: source.id,
          nodeId: source.rootNodeId,
          providerThreadId: old.providerThread.id,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          startedAt: now,
          updatedAt: now,
          completedAt: now,
          title: null,
        };
        const history = {
          ...base,
          id: firstItemId,
          type: "assistant_message",
          status: "completed",
          ordinal: 4,
          messageId: MessageId.make("fixture-plan"),
          text: transcript,
          streaming: false,
        } as const;
        const correction = {
          ...base,
          id: correctionId,
          type: "assistant_message",
          status: "completed",
          ordinal: 5,
          messageId: MessageId.make("fixture-correction"),
          text: "The parser tests now pass. Review the diff before opening the PR.",
          streaming: false,
        } as const;
        yield* events.write({
          events: [turnItemUpdatedEvent("checkpoint-history", history, now)],
        });
        const failure = Stream.runHead(
          orchestrator
            .streamDomainEventsFrom(result.sequence)
            .pipe(
              Stream.filter(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.id === source.id &&
                  event.payload.status === "failed",
              ),
            ),
        );
        yield* Queue.offer(turns[0]!.events, {
          type: "turn.terminal",
          driver,
          providerThreadId: old.providerThread.id,
          providerTurnId: providerTurn.id,
          runOrdinal: source.ordinal,
          failureItemOrdinal: 1,
          status: "failed",
          ...(scenario === "late-task-overflow" || scenario === "cold-retry"
            ? { promptDropped: true as const }
            : {}),
          threadDisposition: "reusable",
          failure: {
            class: "usage_limit",
            message: "Window exhausted",
            code: null,
            retryable: null,
            resetAt,
          },
        });
        yield* failure;
        yield* events.write({
          events: [turnItemUpdatedEvent("checkpoint-correction", correction, now)],
        });
        const pr = { host: "github.com", repository: "acme/parser", number: 12 };
        const syncChecks = (checksState: "pending" | "passing") =>
          orchestrator.dispatch({
            type: "thread.pull-request-link.sync",
            commandId: CommandId.make(`checkpoint-checks-${checksState}`),
            threadId,
            ...pr,
            stack: null,
            snapshot: {
              state: "open",
              title: "Fix parser",
              headBranch: "parser",
              baseBranch: "main",
              checksState,
              isDraft: false,
              updatedAt: null,
              syncedAt: DateTime.formatIso(now),
            },
          });
        const task = {
          id: NodeId.make(`checkpoint-task-${"r".repeat(112)}`),
          threadId,
          runId: source.id,
          parentNodeId: source.rootNodeId ?? NodeId.make("checkpoint-task-parent"),
          origin: "app_owned",
          createdBy: "agent",
          driver,
          providerInstanceId: instanceId,
          providerThreadId: old.providerThread.id,
          childThreadId: ThreadId.make(`checkpoint-child-${"r".repeat(111)}`),
          nativeTaskRef: null,
          prompt: "Check docs",
          title: "Documentation review and parser compatibility checks".repeat(4),
          model: null,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        } as const;
        const updateTask = (completed: boolean) =>
          events.write({
            events: [
              {
                id: EventId.make(completed ? "checkpoint-task-complete" : "checkpoint-task-start"),
                type: "subagent.updated",
                threadId,
                runId: source.id,
                occurredAt: now,
                payload: completed
                  ? { ...task, status: "completed", completedAt: now, result: "Docs reviewed" }
                  : task,
              },
            ],
          });
        const extraTasks = (count: number) =>
          Array.from({ length: count }, (_, index) => ({
            ...task,
            id: NodeId.make(`running-task-${index}-${"x".repeat(110)}`),
            childThreadId: ThreadId.make(`running-child-${index}-${"y".repeat(110)}`),
          }));
        const writeTasks = (tasks: ReadonlyArray<OrchestrationV2Subagent>) =>
          events.write({
            events: tasks.map((payload) => ({
              id: EventId.make(`checkpoint-extra-${payload.id}`),
              type: "subagent.updated",
              threadId,
              runId: source.id,
              occurredAt: now,
              payload,
            })),
          });
        if (manyInstructions) {
          yield* events.write({
            events: Array.from({ length: 160 }, (_, index) => [
              turnItemUpdatedEvent(
                `checkpoint-ordinary-user-${index}`,
                {
                  ...base,
                  type: "user_message",
                  inputIntent: "turn_start",
                  id: ordinaryItemId(index),
                  messageId: ordinaryMessageId(index),
                  status: "completed",
                  ordinal: 20 + index * 2,
                  createdBy: "user",
                  creationSource: "web",
                  attachments: [],
                  text: `Fixture memo ${index}. ${"Review the generated output. ".repeat(4)} ${index === 80 ? olderRule : ""}`,
                },
                now,
              ),
              turnItemUpdatedEvent(
                `checkpoint-ordinary-assistant-${index}`,
                {
                  ...history,
                  id: TurnItemId.make(`item:memo-response-${index}`),
                  messageId: MessageId.make(`memo-response-${index}`),
                  ordinal: 21 + index * 2,
                  text: "Parser verification finished, documentation remains. ".repeat(11),
                },
                now,
              ),
            ]).flat(),
          });
        }
        if (scenario === "human-history") {
          const userItems = [
            `${"Earlier notes ".repeat(110)}${earlyRule}`,
            `${'🙂"'.repeat(1_000)}${middleRule}${'💡"'.repeat(1_000)}`,
            `${"Long brief. ".repeat(3_000)}${largeBriefRule}${"More detail. ".repeat(2_000)}`,
            "Keep the existing branch.",
            "Wait for the documentation before posting.",
            "Continue with the parser.",
          ];
          yield* events.write({
            events: [
              ...userItems.map((text, index) =>
                turnItemUpdatedEvent(
                  `checkpoint-user-rule-${index}`,
                  {
                    ...base,
                    type: "user_message",
                    inputIntent: "turn_start",
                    id: instructionIds[index] ?? TurnItemId.make(`item:checkpoint-user-${index}`),
                    messageId: MessageId.make(`checkpoint-user-rule-${index}`),
                    status: "completed",
                    ordinal: 6 + index,
                    createdBy: "user",
                    creationSource: "web",
                    attachments: [],
                    text,
                  },
                  now,
                ),
              ),
              ...Array.from({ length: 120 }, (_, index) =>
                turnItemUpdatedEvent(
                  `checkpoint-noise-${index}`,
                  {
                    ...history,
                    id: TurnItemId.make(`item:checkpoint-noise-${index}`),
                    messageId: MessageId.make(`checkpoint-noise-${index}`),
                    ordinal: 20 + index,
                    text: "Filler from simulated assistant work. ".repeat(95),
                  },
                  now,
                ),
              ),
            ],
          });
        }
        if (readyScenario) {
          yield* orchestrator.dispatch({
            type: "thread.pull-request.link",
            commandId: CommandId.make("checkpoint-link-pr"),
            threadId,
            ...pr,
            url: "https://github.com/acme/parser/pull/12",
            source: "manual",
          });
          yield* syncChecks("pending");
          if (scenario === "ready") {
            yield* writeTasks([
              ...extraTasks(2),
              ...Array.from({ length: 23 }, (_, index) => ({
                ...task,
                id: NodeId.make(`finished-idle-${index}-${"x".repeat(110)}`),
                childThreadId: null,
                origin: "provider_native" as const,
                status: "idle" as const,
                completedAt: now,
                updatedAt: DateTime.subtract(now, { seconds: 1 }),
              })),
              { ...task, id: NodeId.make("held-child"), status: "idle" },
              {
                ...task,
                id: NodeId.make("parked-worker"),
                origin: "provider_native",
                status: "idle",
                parked: true,
              },
            ]);
          }
          yield* updateTask(false);
        }
        if (scenario === "ready") {
          const requestId = RuntimeRequestId.make("approval-1");
          yield* events.write({
            events: [
              turnItemUpdatedEvent(
                "delegated-brief",
                {
                  ...base,
                  type: "user_message",
                  inputIntent: "steer",
                  id: TurnItemId.make("delegated-brief"),
                  messageId: MessageId.make("brief"),
                  status: "completed",
                  ordinal: 8,
                  createdBy: "agent",
                  creationSource: "mcp",
                  attachments: [
                    {
                      type: "file",
                      id: "checkpoint-pasted-log",
                      name: "pasted-text.txt",
                      mimeType: "text/plain",
                      sizeBytes: 12,
                      source: { _tag: "pasted-text" },
                    },
                  ],
                  text:
                    "Delegated task. " +
                    "context ".repeat(200) +
                    delegatedCondition +
                    "context ".repeat(200),
                },
                now,
              ),
              turnItemUpdatedEvent(
                "fault-test",
                makeDynamicToolItem(threadId, TurnItemId.make("fault-test"), now, {
                  ...base,
                  status: "completed",
                  ordinal: 9,
                  input: { suite: "fault" },
                  output: { log: "noise ".repeat(148) + testResult + "noise ".repeat(148) },
                }),
                now,
              ),
              turnItemUpdatedEvent(
                "check-result",
                {
                  ...base,
                  type: "command_execution",
                  id: TurnItemId.make("check-result"),
                  status: "completed",
                  ordinal: 10,
                  input: "check format",
                  exitCode: 0,
                  output: "log ".repeat(5000) + "Format checks passed in 28s." + "log ".repeat(230),
                },
                now,
              ),
              turnItemUpdatedEvent(
                "approval",
                {
                  ...base,
                  type: "approval_request",
                  id: TurnItemId.make("scoped-decision"),
                  status: "completed",
                  ordinal: 11,
                  requestId,
                  requestKind: "command",
                  prompt: "Inspect only the staged fixtures?",
                  appName: "Fixture inspector",
                  options: [
                    {
                      decision: "acceptAlways",
                      label: "Allow for this project only",
                      scope: "project",
                    },
                  ],
                },
                now,
              ),
              {
                id: EventId.make("resolved-decision"),
                type: "runtime-request.updated",
                threadId,
                runId: source.id,
                occurredAt: now,
                payload: {
                  id: requestId,
                  nodeId: source.rootNodeId!,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "command",
                  status: "resolved",
                  responseCapability: { type: "message" },
                  createdAt: now,
                  resolvedAt: now,
                  decision: "acceptAlways",
                },
              },
            ],
          });
        }
        if (scenario === "cold-retry") {
          yield* events.write({
            events: [
              "Publish the docs. Keep every record intact.",
              ...Array.from({ length: 8 }, (_, i) => "Check batch " + i + ". " + "x".repeat(900)),
              "Correction. Review only. Do not publish. " +
                "a".repeat(600) +
                "Keep the branch private." +
                "b".repeat(1800),
            ].map((text, index) =>
              turnItemUpdatedEvent(
                "missed-human-" + index,
                {
                  ...base,
                  id: TurnItemId.make("missed-human-" + index),
                  ordinal: 6 + index,
                  type: "user_message",
                  inputIntent: "steer",
                  status: "completed",
                  createdBy: "user",
                  creationSource: "web",
                  messageId: MessageId.make("missed-human-" + index),
                  attachments: [],
                  text,
                },
                now,
              ),
            ),
          });
        }
        if (multiChunk || scenario === "late-task-overflow") {
          yield* events.write({
            events: [
              "Parser work in progress.",
              "Parser fix merged in change 817. Issue closed.",
            ].map((text, index) =>
              turnItemUpdatedEvent(
                "report-" + index,
                {
                  ...base,
                  id: TurnItemId.make("report-" + index),
                  ordinal: 6 + index,
                  type: "user_message",
                  inputIntent: "steer",
                  status: "completed",
                  createdBy: "agent",
                  creationSource: "mcp",
                  messageId: MessageId.make("report-" + index),
                  attachments: [],
                  text,
                },
                now,
              ),
            ),
          });
        }
        if (multiChunk) {
          yield* events.write({
            events: Array.from({ length: 11 }, (_, index) =>
              turnItemUpdatedEvent(
                `checkpoint-chunk-${index}`,
                {
                  ...history,
                  id: TurnItemId.make(`checkpoint-chunk-item-${index}`),
                  messageId: MessageId.make(`checkpoint-chunk-message-${index}`),
                  ordinal: 8 + index,
                  text: `Parser validation ${index}. ${"Synthetic text. ".repeat(600)}`,
                },
                now,
              ),
            ),
          });
        }
        const threads = yield* ThreadManagement.ThreadManagementService;
        const workflowTurn = { threadId, runId: source.id, resume: true };
        if (workflow)
          assert.deepEqual(yield* threads.recoverWorkflowTurn(workflowTurn), { status: "pending" });
        if (snoozedRetry) {
          yield* orchestrator.dispatch({
            type: "thread.snooze",
            commandId: CommandId.make("checkpoint-delay-retry"),
            threadId,
            snoozedUntil: expires(120),
          });
        }
        const before = yield* events.latestSequence();
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const candidates = yield* store.getLimitRecoveryCandidates({
          now,
          autoResume: true,
          snooze: false,
          includePendingResumes: true,
        });
        assert.lengthOf(
          candidates,
          1,
          JSON.stringify(
            (yield* orchestrator.getThreadProjection(threadId)).turnItems.filter(
              (item) => item.type === "error",
            ),
          ),
        );
        const beforeReads = handoffReads;
        yield* sweep;
        assert.isTrue((yield* store.getThread(threadId)).limitRecovery?.autoResume);
        if (multiChunk) {
          yield* Deferred.await(secondChunkInvoked);
          const checkpoints = yield* ThreadCheckpointService.ThreadCheckpoints;
          const saved = (yield* store.getThreadRecords(threadId, [
            "contextHandoffs",
          ])).contextHandoffs.find(
            ({ id }) => id === ThreadCheckpointService.preparedThreadCheckpointId(threadId),
          );
          assert.equal(saved?.history?.checkpoint?.nextChunk, 1);
          yield* sweep;
          assert.equal(calls, 2);
          if (scenario === "retry-partial") {
            yield* TestClock.adjust("1 second");
            assert.equal(calls, 2);
            yield* TestClock.adjust("1 second");
          } else {
            yield* checkpoints.preparePaused([]);
            const rebuilt = yield* Layer.build(
              ThreadCheckpointService.layer.pipe(
                Layer.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer))),
                Layer.provide(
                  ServerConfig.layerTest(cwd, { prefix: "t3-checkpoint-restart-" }).pipe(
                    Layer.provide(NodeServices.layer),
                  ),
                ),
              ),
            );
            const restarted = yield* ThreadCheckpointService.ThreadCheckpoints.pipe(
              Effect.provide(rebuilt),
            );
            yield* restarted.preparePaused([
              {
                id: threadId,
                latestRunId: source.id,
                revision: 0,
                resumeAtMs: Date.parse(resetAt),
              },
            ]);
          }
        }
        if (
          multiChunk ||
          readyScenario ||
          rotatesForCacheTest ||
          scenario === "cache-warms-after-ready" ||
          scenario === "stale" ||
          scenario === "replacement-refused" ||
          scenario === "task-overflow" ||
          scenario === "late-task-overflow"
        ) {
          yield* Stream.runHead(
            orchestrator
              .streamDomainEventsFrom(before)
              .pipe(
                Stream.filter(
                  (event) =>
                    event.type === "context-handoff.updated" &&
                    event.payload.status === "pending" &&
                    event.payload.history?.checkpoint !== undefined &&
                    event.payload.history.checkpoint.nextChunk === undefined,
                ),
              ),
          );
        } else if (!warmCache && scenario !== "disabled" && scenario !== "same-instance") {
          yield* Deferred.await(invoked);
        }
        if (snoozedRetry) {
          yield* TestClock.adjust("40 seconds");
          yield* sweep;
          assert.lengthOf(turns, 1);
          assert.isFalse(
            yield* Deferred.isDone(pausedInterrupted),
            "preparation survives the provider reset while snoozed",
          );
          yield* Deferred.succeed(finishSnoozedCheckpoint, undefined);
          yield* Stream.runHead(
            orchestrator
              .streamDomainEventsFrom(before)
              .pipe(
                Stream.filter(
                  (event) =>
                    event.type === "context-handoff.updated" &&
                    event.payload.targetRunId === source.id &&
                    event.payload.history?.checkpoint !== undefined &&
                    event.payload.history.checkpoint.nextChunk === undefined,
                ),
              ),
          );
        }
        if (warmCache) {
          yield* sweep;
          assert.equal(calls, 0);
          assert.equal(handoffReads, beforeReads);
          assert.equal(
            yield* store.getPromptCacheExpiry(threadId, source.id),
            Date.parse(expires(120)),
          );
        }
        if (resetMovesEarlier) {
          const earlierReset = expires(20);
          const failureItem = (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
            (item) => item.type === "error" && item.runId === source.id,
          );
          assert(failureItem?.type === "error");
          yield* events.write({
            events: [
              turnItemUpdatedEvent(
                "checkpoint-updated-reset",
                {
                  ...failureItem,
                  failure: { ...failureItem.failure!, resetAt: earlierReset },
                },
                now,
              ),
            ],
          });
          if (scenario === "cache-warms-in-flight") {
            yield* sweep;
            assert.equal((yield* store.getThread(threadId)).limitRecovery?.resetAt, earlierReset);
            yield* Deferred.await(pausedInterrupted);
            assert.equal(calls, 1);
          }
        }
        if (scenario === "task-overflow") yield* writeTasks(extraTasks(10));
        if (scenario === "late-task-overflow") lateTasks = extraTasks(10);
        if (scenario === "still-preparing") {
          const settings = yield* ServerSettings.ServerSettingsService;
          const preferences = yield* settings.getSettings;
          yield* settings.updateSettings({
            promptSuggestionsEnabled: !preferences.promptSuggestionsEnabled,
          });
          yield* orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("checkpoint-rename"),
            threadId,
            title: "Renamed during preparation",
          });
          yield* sweep;
          assert.equal(calls, 1);
          assert.isFalse(yield* Deferred.isDone(pausedInterrupted));
          yield* settings.updateSettings({
            textGenerators: {
              [auxiliary.instanceId]: {
                update: {
                  ...checkpointSettings.textGenerators[auxiliary.instanceId]!,
                  enabled: false,
                },
              },
            },
          });
          yield* sweep;
          yield* Deferred.await(pausedInterrupted);
        }
        if (scenario === "stale") {
          yield* events.write({
            events: [
              turnItemUpdatedEvent(
                "checkpoint-edited",
                { ...correction, text: "Do not open a PR yet." },
                now,
              ),
            ],
          });
        }
        if (readyScenario) {
          yield* updateTask(true);
          updateChecksDuringStart = syncChecks("passing").pipe(Effect.asVoid, Effect.orDie);
          const queued = makeRun(threadId, RunId.make("checkpoint-queued"), now, {
            ordinal: source.ordinal + 1,
            userMessageId: MessageId.make("checkpoint-queued-message"),
            status: "queued",
          });
          yield* events.write({
            events: [runEvent("checkpoint-queued", "run.created", queued, now)],
          });
        }
        if (coldRetry || warmPrevious) {
          const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const providerSessionId = old.providerThread.providerSessionId;
          assert(providerSessionId !== null);
          yield* sessions.release({
            providerSessionId,
            reason: "idle_timeout",
          });
        }
        assert.lengthOf(turns, 1);
        yield* TestClock.adjust(
          snoozedRetry ? "80 seconds" : resetMovesEarlier ? "20 seconds" : "1 minute",
        );
        yield* sweep;
        if (workflow) {
          yield* worker.drain();
          assert.lengthOf(turns, 1);
          assert.deepEqual(yield* threads.recoverWorkflowTurn(workflowTurn), { status: "pending" });
        }
        yield* worker.drain();
        yield* sweep;
        yield* worker.drain();
        const useLegacyCheckpoint = Effect.fnUntraced(function* (
          snapshot: typeof projection,
          targetRunId: RunId,
        ) {
          const saved = snapshot.contextHandoffs.find(
            (handoff) =>
              handoff.targetRunId === targetRunId && handoff.history?.checkpoint !== undefined,
          );
          assert(saved?.history?.checkpoint);
          assert.isUndefined(saved.delivery);
          yield* events.write({
            events: [
              {
                id: EventId.make("legacy-checkpoint"),
                type: "context-handoff.updated",
                threadId,
                runId: targetRunId,
                occurredAt: now,
                payload: {
                  ...saved,
                  history: {
                    ...saved.history,
                    checkpoint: {
                      ...saved.history.checkpoint,
                      prefix: "legacy",
                      retryPositions: undefined,
                      originalItemIds: ["turn-item:message:checkpoint-user"],
                      originals: [
                        JSON.stringify({
                          id: "turn-item:message:checkpoint-user",
                          author: "user",
                          text: originalGoal,
                        }),
                        "Obsolete report.",
                      ],
                    },
                  },
                },
              },
            ],
          });
          return saved;
        });
        if (scenario === "late-task-overflow") {
          assert.lengthOf(turns, 1);
          const blocked = yield* orchestrator.getThreadProjection(threadId);
          const failed = blocked.runs.find(
            (run) => run.usageLimitContinuationOfRunId === source.id,
          );
          assert.equal(failed?.status, "failed");
          assert.isTrue(
            blocked.turnItems.some(
              (item) =>
                item.type === "error" &&
                item.failure.message.includes("could not include all active delegated tasks") &&
                item.failure.message.includes(
                  "send a message to continue with the saved checkpoint",
                ),
            ),
          );
          assert(failed);
          const saved = yield* useLegacyCheckpoint(blocked, failed.id);
          yield* TestClock.adjust("30 minutes");
          yield* sweep;
          yield* worker.drain();
          assert.lengthOf(turns, 1);
          lateTasks = [];
          const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const providerSessionId = old.providerThread.providerSessionId;
          assert(providerSessionId !== null);
          yield* sessions.release({ providerSessionId, reason: "idle_timeout" });
          lostSession = true;
          const delayed = yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("checkpoint-resume-after-late-overflow"),
            threadId,
            messageId: MessageId.make("checkpoint-resume-after-late-overflow"),
            text: "Continue the parser work",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          assert.lengthOf(turns, 2);
          assert.deepEqual(turns[1]!.turn.message.attachments, [image]);
          lostSession = false;
          assert.notInclude(turns[1]!.turn.message.text, "Obsolete report.");
          assert.lengthOf(turns[1]!.turn.message.text.match(/Do not publish\./g) ?? [], 1);
          assert.lengthOf(turns[1]!.turn.message.text.match(/Parser work in progress/g) ?? [], 1);
          assert.include(
            turns[1]!.turn.message.text,
            "Keep the existing branch and open a PR only.",
          );
          assert.include(turns[1]!.turn.message.text, "The parser tests now pass");
          assert.lengthOf(
            turns[1]!.turn.message.text.match(/Continuity checkpoint for the same conversation/g) ??
              [],
            1,
          );
          yield* finishTurn(turns[1]!, delayed.sequence);
          const delivered = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            delivered.contextHandoffs.find(({ id }) => id === saved.id)?.delivery?.status,
            "inline",
          );
          const recovery = delivered.contextHandoffs.find(
            (handoff) =>
              handoff.targetRunId === turns[1]!.turn.runId &&
              handoff.strategy === "full_thread_summary",
          );
          assert(recovery);
          assert.isAbove(recovery.coveredRunOrdinals.from, saved.coveredRunOrdinals.to);
          yield* start("checkpoint-ordinary-after-late-overflow");
          yield* worker.drain();
          assert.lengthOf(turns, 3);
          assert.isEmpty(turns[2]!.turn.message.attachments);
          assert.notInclude(turns[2]!.turn.message.text, "Parser work in progress.");
          assert.notInclude(
            turns[2]!.turn.message.text,
            "Continuity checkpoint for the same conversation",
          );
          return;
        }
        assert.lengthOf(turns, 2);
        const retry = turns[1]!.turn;
        if (scenario === "second-limit") assert.deepEqual(retry.message.attachments, [image]);
        if (coldRetry) assert.deepEqual(initiallyLoaded, [undefined, undefined]);
        if (warmPrevious)
          assert.deepEqual(initiallyLoaded, [
            undefined,
            old.providerThread.nativeThreadRef?.nativeId,
          ]);
        assert.deepEqual(retry.modelSelection, modelSelection);
        assert.equal(retry.threadId, threadId);
        assert.equal(retry.runtimePolicy.cwd, cwd);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(after.thread.branch, "parser");
        assert.equal(
          after.runs.filter((run) => run.usageLimitContinuationOfRunId === source.id).length,
          1,
        );
        if (readyScenario || snoozedRetry || rotatesForCacheTest || multiChunk) {
          assert.notEqual(
            retry.providerThread.nativeThreadRef?.nativeId,
            old.providerThread.nativeThreadRef?.nativeId,
          );
          assert.include(retry.message.text, "The parser tests now pass");
          if (multiChunk) {
            assert.include(retry.message.text, "Parser fix merged in change 817. Issue closed.");
            assert.isBelow(
              retry.message.text.indexOf("Parser work in progress."),
              retry.message.text.indexOf("Parser fix merged"),
            );
          }
          if (scenario === "ready") {
            assertEvidence(retry.message.text);
            assertEvidence(prompts[0]!, true);
            assert.include(retry.message.text, '"taskId":"held-child"');
            assert.include(retry.message.text, '"status":"idle","held":true');
            assert.include(retry.message.text, '"taskId":"parked-worker"');
            assert.include(retry.message.text, '"status":"waiting"');
            for (const index of [0, 1]) {
              assert.include(retry.message.text, `running-task-${index}-${"x".repeat(110)}`);
              assert.include(retry.message.text, `running-child-${index}-${"y".repeat(110)}`);
            }
          }
          if (scenario === "human-history") {
            for (const rule of [earlyRule, middleRule, largeBriefRule]) {
              assert.isTrue(
                prompts.some((prompt) => prompt.includes(rule)),
                rule,
              );
              assert.include(retry.message.text, rule);
            }
          }
          if (readyScenario) {
            assert.include(retry.message.text, '"checks":"passing"');
            assert.notInclude(retry.message.text, '"checks":"pending"');
            assert.include(
              retry.message.text,
              `"taskId":"${task.id}","childThreadId":"${task.childThreadId}","status":"completed"`,
            );
            assert.include(retry.message.text, "checkpoint-queued-message");
          }
          assert.include(retry.message.text, "Continuity checkpoint for the same conversation");
          if (scenario === "cold-retry") {
            assert.include(retry.message.text, "Publish the docs. Keep every record intact.");
            assert.include(retry.message.text, "Keep the branch private.");
            assert.isBelow(
              retry.message.text.indexOf("Publish the docs. Keep every record intact."),
              retry.message.text.indexOf("Correction. Review only."),
            );
            assert.isBelow(Buffer.byteLength(retry.message.text), 64_000);
          } else
            assert.isBelow(
              Buffer.byteLength(retry.message.text),
              Buffer.byteLength(transcript) / 4,
            );
          const accepted = after.contextHandoffs.find(
            (handoff) => handoff.delivery?.status === "inline",
          );
          assert.equal(
            accepted?.delivery?.nativeThreadId,
            retry.providerThread.nativeThreadRef?.nativeId,
          );
          assert.equal(
            (retry.message.text.match(/Continuity checkpoint for the same conversation/g) ?? [])
              .length,
            1,
          );
        } else {
          assert.equal(
            retry.providerThread.nativeThreadRef?.nativeId,
            old.providerThread.nativeThreadRef?.nativeId,
          );
          assert.notInclude(retry.message.text, "Continuity checkpoint for the same conversation");
        }
        if (warmAtRetry) {
          assert.equal(calls, warmCache ? 0 : 1);
          if (warmCache) assert.equal(handoffReads, beforeReads);
          assert.isFalse(
            after.contextHandoffs.some(({ delivery }) => delivery?.status === "inline"),
          );
          if (scenario === "cache-warms-after-ready")
            assert.isTrue(
              after.contextHandoffs.some(({ history }) => history?.checkpoint !== undefined),
            );
          if (workflow)
            assert.deepEqual(yield* threads.recoverWorkflowTurn(workflowTurn), {
              status: "continued",
              runId: retry.runId,
            });
          return;
        }
        if (manyInstructions) {
          assert.isTrue(prompts.some((prompt) => prompt.includes(olderRule)));
          assert.include(
            retry.message.text,
            `thread_read(${JSON.stringify({ threadId, view: "messages", afterPosition: -1 })})`,
          );
          assert.include(retry.message.text, "Pass each returned nextPosition");
          assert.include(retry.message.text, ordinaryItemId(80));
          assert.notInclude(retry.message.text, ordinaryItemId(79));
          let cursor = -1;
          let recovered = false;
          while (!recovered) {
            const page = yield* orchestrator.getTimelinePage(threadId, {
              afterPosition: cursor,
              view: "messages",
              limit: 25,
            });
            recovered = page.items.some(
              ({ item, sourceThreadId }) =>
                sourceThreadId === threadId &&
                item.id === ordinaryItemId(79) &&
                item.type === "user_message" &&
                item.text.includes("Fixture memo 79."),
            );
            const last = page.items.at(-1);
            if (!last || !page.hasMore) break;
            cursor = last.position;
          }
          assert.isTrue(recovered);
        }
        const firstPreparationCalls = calls;
        if (scenario !== "human-history" && !manyInstructions)
          assert.equal(
            calls,
            scenario === "disabled" || scenario === "same-instance"
              ? 0
              : multiChunk || scenario === "exhausted-retries"
                ? 3
                : 1,
          );
        if (!readyScenario || scenario === "cold-retry") return;
        updateChecksDuringStart = Effect.void;
        const queued = after.runs.find(({ id }) => id === RunId.make("checkpoint-queued"))!;
        yield* events.write({
          events: [
            runEvent(
              "checkpoint-queued-cancel",
              "run.updated",
              { ...queued, status: "cancelled" },
              now,
            ),
          ],
        });
        const retryRun = after.runs.find((run) => run.id === retry.runId)!;
        const waitingForEnd = Stream.runHead(
          orchestrator
            .streamDomainEventsFrom(before)
            .pipe(
              Stream.filter(
                (event) =>
                  event.type === "run.updated" &&
                  event.runId === retry.runId &&
                  event.payload.status === "completed",
              ),
            ),
        );
        const retriedTurn = yield* Stream.runHead(
          orchestrator
            .streamDomainEventsFrom(before)
            .pipe(
              Stream.filter(
                (event) => event.type === "provider-turn.updated" && event.runId === retry.runId,
              ),
            ),
        );
        assert(retriedTurn._tag === "Some" && retriedTurn.value.type === "provider-turn.updated");
        const later = yield* DateTime.now;
        yield* events.write({
          events: [
            turnItemUpdatedEvent(
              "checkpoint-later-work",
              {
                ...history,
                id: TurnItemId.make("item:later-work"),
                runId: retry.runId,
                nodeId: retryRun.rootNodeId,
                text: "new output from docs validation\n".repeat(1_800),
                updatedAt: later,
              },
              later,
            ),
            turnItemUpdatedEvent(
              "checkpoint-later-correction",
              {
                ...base,
                id: laterCorrection,
                runId: retry.runId,
                nodeId: retryRun.rootNodeId,
                type: "user_message",
                inputIntent: "turn_start",
                status: "completed",
                ordinal: 7,
                createdBy: "user",
                creationSource: "web",
                updatedAt: later,
                messageId: MessageId.make("fixture-later-correction"),
                attachments: [],
                text: "Hold the PR until the documentation is ready.",
              },
              later,
            ),
          ],
        });
        if (scenario === "second-limit" || scenario === "human-history" || manyInstructions) {
          const secondReset = DateTime.formatIso(DateTime.add(later, { minutes: 20 }));
          const secondFailure = Stream.runHead(
            orchestrator
              .streamDomainEventsFrom(before)
              .pipe(
                Stream.filter(
                  (event) =>
                    event.type === "run.updated" &&
                    event.payload.id === retry.runId &&
                    event.payload.status === "failed",
                ),
              ),
          );
          yield* Queue.offer(turns[1]!.events, {
            type: "turn.terminal",
            driver,
            providerThreadId: retry.providerThread.id,
            providerTurnId: retriedTurn.value.payload.id,
            runOrdinal: retryRun.ordinal,
            failureItemOrdinal: 1,
            status: "failed",
            failure: {
              class: "usage_limit",
              message: "Window exhausted again",
              code: null,
              retryable: null,
              resetAt: secondReset,
            },
            threadDisposition: "reusable",
          });
          yield* secondFailure;
          const preSecondCheckpoint = yield* events.latestSequence();
          yield* sweep;
          yield* Stream.runHead(
            orchestrator
              .streamDomainEventsFrom(preSecondCheckpoint)
              .pipe(
                Stream.filter(
                  (event) =>
                    event.type === "context-handoff.updated" &&
                    event.payload.targetRunId === retry.runId &&
                    event.payload.history?.checkpoint !== undefined &&
                    event.payload.history.checkpoint.nextChunk === undefined,
                ),
              ),
          );
          yield* TestClock.adjust("20 minutes");
          yield* sweep;
          yield* worker.drain();
          yield* sweep;
          yield* worker.drain();
          assert.lengthOf(turns, 3);
          const resumed = turns[2]!.turn;
          if (manyInstructions) {
            assert.isAbove(calls, firstPreparationCalls);
            assert.isBelow(calls - firstPreparationCalls, firstPreparationCalls);
            assert.isFalse(
              prompts
                .slice(firstPreparationCalls)
                .some((prompt) => prompt.includes("Fixture memo 80.")),
            );
            assert.include(resumed.message.text, '"afterPosition":-1');
            assert.notEqual(
              resumed.providerThread.nativeThreadRef?.nativeId,
              retry.providerThread.nativeThreadRef?.nativeId,
            );
            return;
          }

          if (scenario === "human-history") {
            for (const id of instructionIds) assert.include(resumed.message.text, id);
            assert.include(resumed.message.text, "User messages without a full verbatim copy");
            return;
          }
          assert.equal(calls, 2);
          assert.deepEqual(resumed.message.attachments, [image]);
          assert.notEqual(
            resumed.providerThread.nativeThreadRef?.nativeId,
            retry.providerThread.nativeThreadRef?.nativeId,
          );
          assert.include(resumed.message.text, "Hold the PR until the documentation is ready.");
          return;
        }
        if (scenario === "ready") {
          yield* Queue.offer(turns[1]!.events, {
            type: "provider_turn.updated",
            driver,
            threadId,
            providerTurn: {
              ...retriedTurn.value.payload,
              tokenUsage: usage(DateTime.formatIso(DateTime.add(later, { minutes: 5 })), later),
            },
          });
        }
        yield* Queue.offer(turns[1]!.events, {
          type: "turn.terminal",
          driver,
          providerThreadId: retry.providerThread.id,
          providerTurnId: retriedTurn.value.payload.id,
          runOrdinal: retryRun.ordinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* waitingForEnd;
        yield* worker.drain();
        const send = (id: string, text: string) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId,
            messageId: MessageId.make(id),
            text,
            attachments:
              unreadableAttachment && id === "checkpoint-refused-follow-up" ? [image] : [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
        const discardedText = "Discard the temporary parser workaround.";
        if (rewindAfterCompaction) {
          const discarded = yield* send("discard-by-rewind", discardedText);
          yield* worker.drain();
          assert.lengthOf(turns, 3);
          yield* finishTurn(turns[2]!, discarded.sequence);
        }
        yield* send("manual-checkpoint", "/compact");
        if (scenario === "ready") {
          const draining = yield* worker.drain().pipe(Effect.forkScoped);
          yield* Deferred.await(manualInvoked);
          yield* TestClock.adjust("100 seconds");
          yield* Deferred.succeed(finishManual, undefined);
          yield* Fiber.join(draining);
        }
        if (scenario === "manual-cancel") {
          const draining = yield* worker.drain().pipe(Effect.forkScoped);
          yield* Deferred.await(manualInvoked);
          const otherThread = ThreadId.make("checkpoint-shared-checkout");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("checkpoint-other-create"),
            threadId: otherThread,
            projectId,
            title: "Shared checkout",
            createdBy: "user",
            creationSource: "web",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "parser",
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("checkpoint-other-message"),
            threadId: otherThread,
            messageId: MessageId.make("checkpoint-other-message"),
            text: "Check the docs",
            createdBy: "user",
            creationSource: "web",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          yield* worker.drain();
          assert.equal(turns[2]?.turn.threadId, otherThread);
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("checkpoint-stop-manual"),
            threadId,
          });
          yield* Deferred.await(manualInterrupted);
          yield* Fiber.join(draining);
          assert.lengthOf(turns, 3);
          return;
        }
        yield* worker.drain();
        assert.equal(calls, 2);
        assert.lengthOf(turns, rewindAfterCompaction ? 3 : 2);
        const compacted = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(compacted.runs.at(-1)?.status, "completed");
        if (rewindAfterCompaction) {
          if (stopBeforePrompt) {
            holdBeforePrompt = true;
            const sent = yield* send(
              "checkpoint-stopped-prompt",
              "This prompt is stopped before calling the adapter.",
            );
            const starting = yield* worker.drain().pipe(Effect.forkScoped);
            yield* Deferred.await(preSendEntered);
            const beforeStop = yield* orchestrator.getThreadProjection(threadId);
            const saved = beforeStop.contextHandoffs.find(
              (handoff) =>
                handoff.targetRunId === compacted.runs.at(-1)?.id &&
                handoff.history?.checkpoint !== undefined,
            );
            assert(saved);
            assert.equal(saved.delivery?.status, stopBeforeAdapter ? "pending" : undefined);
            const running = yield* Stream.runHead(
              orchestrator
                .streamDomainEventsFrom(sent.sequence)
                .pipe(
                  Stream.filter(
                    (event) => event.type === "run.updated" && event.payload.status === "running",
                  ),
                ),
            );
            assert(running._tag === "Some" && running.value.type === "run.updated");
            const stoppedRunId = running.value.payload.id;
            assert.lengthOf(turns, 3);
            yield* orchestrator.dispatch({
              type: "thread.stop",
              commandId: CommandId.make("stop-before-checkpoint-prompt"),
              threadId,
              stopDelegatedTasks: false,
            });
            yield* Deferred.succeed(releasePreSend, undefined);
            yield* Fiber.join(starting);
            const stopped = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(stopped.runs.find(({ id }) => id === stoppedRunId)?.status, "interrupted");
            assert.isUndefined(stopped.contextHandoffs.find(({ id }) => id === saved.id)?.delivery);
            assert.lengthOf(turns, 3);
          }
          if (oversizedFollowUp || taskOverflowFollowUp || refusedFollowUp) {
            if (taskOverflowFollowUp) lateTasks = extraTasks(10);
            yield* send(
              "checkpoint-refused-follow-up",
              oversizedFollowUp ? "x".repeat(110_000) : "Continue with the documentation.",
            );
            yield* worker.drain();
            assert.lengthOf(turns, 3);
            const refused = yield* orchestrator.getThreadProjection(threadId);
            const failed = refused.runs.at(-1);
            assert.equal(failed?.status, "failed");
            if (refusedFollowUp) {
              assert.equal(refusedStarts, 1);
            } else {
              assert.isTrue(
                refused.turnItems.some(
                  (item) =>
                    item.runId === failed?.id &&
                    item.type === "error" &&
                    item.failure.message.includes(
                      oversizedFollowUp ? "too little context" : "active delegated tasks",
                    ),
                ),
              );
            }
            lateTasks = [];
          }
          if (droppedStatus !== undefined) {
            const sent = yield* send("checkpoint-dropped-follow-up", "This prompt is dropped.");
            yield* worker.drain();
            assert.lengthOf(turns, 4);
            const { turn, events: queue } = turns[3]!;
            if (!retryDroppedCheckpoint) turns.pop();
            const started = yield* observeTurn(sent.sequence, turn.runId);
            assert(started._tag === "Some" && started.value.type === "provider-turn.updated");
            assert.notEqual(
              turn.providerThread.nativeThreadRef?.nativeId,
              retry.providerThread.nativeThreadRef?.nativeId,
            );
            const beforeDrop = yield* orchestrator.getThreadProjection(threadId);
            const saved = beforeDrop.contextHandoffs.find(
              (handoff) =>
                handoff.targetRunId === compacted.runs.at(-1)?.id &&
                handoff.history?.checkpoint !== undefined,
            );
            assert(saved);
            assert.equal(saved.delivery?.status, "inline");

            const timestamp = yield* DateTime.now;
            const droppedRun = beforeDrop.runs.find(({ id }) => id === turn.runId)!;
            const newerNativeId = "newer-replacement";
            if (stopSettled) {
              const ids = yield* IdAllocator.IdAllocatorV2.pipe(
                Effect.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer))),
              );
              const requestId = ids.derive.runSignalTurnItem({
                runId: turn.runId,
                signal: "interrupt-request",
              });
              yield* events.write({
                events: [
                  turnItemUpdatedEvent(
                    "checkpoint-interrupt-request",
                    {
                      ...base,
                      id: requestId,
                      runId: turn.runId,
                      nodeId: started.value.payload.nodeId,
                      type: "run_interrupt_request",
                      status: "completed",
                      ordinal: 100,
                      message: "Stopped by the user.",
                    },
                    timestamp,
                  ),
                  runEvent(
                    "checkpoint-stop-already-settled",
                    "run.updated",
                    {
                      ...droppedRun,
                      status: "interrupted",
                      completedAt: timestamp,
                    },
                    timestamp,
                  ),
                  ...(newerOwnsSession
                    ? [
                        runEvent(
                          "checkpoint-newer-owner",
                          "run.created",
                          makeRun(threadId, RunId.make("checkpoint-newer-owner"), timestamp, {
                            ordinal: turn.runOrdinal + 1,
                            providerInstanceId: instanceId,
                            providerThreadId: turn.providerThread.id,
                            modelSelection,
                            status: "completed",
                            startedAt: timestamp,
                            completedAt: timestamp,
                          }),
                          timestamp,
                        ),
                        {
                          id: yield* ids.allocate.event({ threadId }),
                          type: "provider-thread.updated" as const,
                          threadId,
                          occurredAt: timestamp,
                          payload: {
                            ...turn.providerThread,
                            nativeThreadRef: {
                              driver,
                              nativeId: newerNativeId,
                              strength: "strong" as const,
                            },
                            lastRunOrdinal: turn.runOrdinal + 1,
                          },
                        },
                        {
                          id: yield* ids.allocate.event({ threadId }),
                          type: "context-handoff.updated" as const,
                          threadId,
                          occurredAt: timestamp,
                          payload: {
                            ...saved,
                            delivery: {
                              nativeThreadId: newerNativeId,
                              status: "inline" as const,
                              itemIds: [],
                            },
                          },
                        },
                      ]
                    : []),
                ],
              });
            }
            if (ingestionFailure)
              yield* Queue.offer(queue, {
                type: "provider_turn.updated",
                driver,
                threadId,
                providerTurn: {
                  ...started.value.payload,
                  status: "interrupted",
                  completedAt: timestamp,
                  promptDropped: true,
                },
              });
            const beforeTerminal = yield* events.latestSequence();
            const terminal = {
              type: "turn.terminal" as const,
              driver,
              providerThreadId: started.value.payload.providerThreadId,
              providerTurnId: started.value.payload.id,
              runOrdinal: turn.runOrdinal,
              threadDisposition: "reusable" as const,
              promptDropped: true as const,
            };
            yield* Queue.offer(
              queue,
              droppedStatus === "failed"
                ? {
                    ...terminal,
                    status: "failed",
                    failureItemOrdinal: 1,
                    failure: {
                      class: retryDroppedCheckpoint ? "usage_limit" : "provider_error",
                      ...(retryDroppedCheckpoint
                        ? { resetAt: DateTime.formatIso(DateTime.add(timestamp, { minutes: 1 })) }
                        : {}),
                      message: "The scripted runtime dropped the prompt.",
                      code: null,
                      retryable: null,
                    },
                  }
                : { ...terminal, status: "interrupted", failure: null },
            );
            yield* Stream.runHead(
              orchestrator
                .streamDomainEventsFrom(beforeTerminal)
                .pipe(
                  Stream.filter(
                    (event) =>
                      event.runId === turn.runId &&
                      (ingestionAfterStop
                        ? event.type === "provider-thread.updated" &&
                          event.payload.nativeThreadRef?.nativeId ===
                            retry.providerThread.nativeThreadRef?.nativeId
                        : stopSettled
                          ? event.type === "turn-item.updated" &&
                            event.payload.type === "run_interrupt_result"
                          : event.type === "run.updated" &&
                            event.payload.status === (ingestionFailure ? "failed" : droppedStatus)),
                  ),
                ),
            );
            yield* worker.drain();
            const settled = yield* orchestrator.getThreadProjection(threadId);
            const active = settled.providerThreads.find(
              ({ id }) => id === settled.thread.activeProviderThreadId,
            );
            const delivery = settled.contextHandoffs.find(({ id }) => id === saved.id)?.delivery;
            if (newerOwnsSession) {
              assert.equal(active?.nativeThreadRef?.nativeId, newerNativeId);
              assert.equal(delivery?.nativeThreadId, newerNativeId);
              return;
            }
            assert.isUndefined(delivery);
            assert.equal(
              active?.nativeThreadRef?.nativeId,
              retry.providerThread.nativeThreadRef?.nativeId,
            );
            if (retryDroppedCheckpoint) {
              yield* useLegacyCheckpoint(settled, saved.targetRunId);
              preparingAfterDrop = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
              yield* sweep;
              assert.isTrue((yield* store.getThread(threadId)).limitRecovery?.autoResume);
              assert.equal(
                (yield* Fiber.await(yield* Deferred.await(preparingAfterDrop)))._tag,
                "Success",
              );
              preparingAfterDrop = undefined;
              assert.equal(calls, 2);
              yield* send("repeat-after-drop", "/compact");
              yield* worker.drain();
              assert.equal(calls, 2);
              const next = yield* send(
                "checkpoint-after-confirmed-drop",
                "Continue after the confirmed drop.",
              );
              yield* worker.drain();
              assert.lengthOf(turns, 5);
              const startedAgain = turns[4]!;
              assert.notEqual(
                startedAgain.turn.providerThread.nativeThreadRef?.nativeId,
                turn.providerThread.nativeThreadRef?.nativeId,
              );
              assert.lengthOf(
                startedAgain.turn.message.text.match(
                  /Continuity checkpoint for the same conversation/g,
                ) ?? [],
                1,
              );
              assert.include(startedAgain.turn.message.text, "This prompt is dropped.");
              yield* finishTurn(startedAgain, next.sequence);
              yield* send("checkpoint-after-delivery", "Continue with the final review.");
              yield* worker.drain();
              assert.lengthOf(turns, 6);
              assert.notInclude(turns[5]!.turn.message.text, "This prompt is dropped.");
              assert.notInclude(
                turns[5]!.turn.message.text,
                "Continuity checkpoint for the same conversation",
              );
              return;
            }
          }
          const checkpoint = compacted.checkpoints.find(
            ({ runId, status }) => runId === retryRun.id && status === "ready",
          );
          assert(checkpoint);
          yield* orchestrator.dispatch({
            type: "checkpoint.rollback",
            commandId: CommandId.make("rewind-after-compaction"),
            threadId,
            checkpointId: checkpoint.id,
            scopeId: checkpoint.scopeId,
            restoreFiles: false,
          });
          yield* worker.drain();
          const rewound = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            rewound.runs.find(({ id }) => id === turns[2]?.turn.runId)?.status,
            "rolled_back",
          );
          assert.equal(rewound.runs.at(-1)?.status, "rolled_back");
          const afterRewind = yield* send("after-rewind", "Continue with only the kept work.");
          yield* worker.drain();
          assert.lengthOf(turns, 4);
          const resumed = turns[3]!.turn;
          const resumedNativeId = resumed.providerThread.nativeThreadRef?.nativeId;
          if (ingestionFailure) {
            // The failed stream closed the session, so the rewind drops it and replays kept turns.
            assert.isDefined(resumedNativeId);
            assert.notInclude(
              turns.slice(0, 3).map(({ turn }) => turn.providerThread.nativeThreadRef?.nativeId),
              resumedNativeId,
            );
          } else assert.include(resumedNativeId, "rewound:");
          assert.include(resumed.message.text, "Hold the PR until the documentation is ready.");
          assert.notInclude(resumed.message.text, discardedText);
          assert.notInclude(
            resumed.message.text,
            "Continuity checkpoint for the same conversation",
          );
          if (stopBeforePrompt) yield* finishTurn(turns[3]!, afterRewind.sequence);
          return;
        }
        if (unknownAcceptance) {
          yield* send("checkpoint-refused-follow-up", "Continue with the documentation.");
          yield* worker.drain();
          assert.equal(refusedStarts, 1);
          const uncertain = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(uncertain.runs.at(-1)?.status, "failed");
          assert.notEqual(
            uncertain.providerThreads.find(
              ({ id }) => id === uncertain.thread.activeProviderThreadId,
            )?.nativeThreadRef?.nativeId,
            retry.providerThread.nativeThreadRef?.nativeId,
          );
          assert.isTrue(
            uncertain.contextHandoffs.some(({ delivery }) => delivery?.status === "pending"),
          );
          return;
        }
        if (scenario === "manual-then-work-command") {
          const slash = yield* send("perform-slash-work", "/implement rename the tokenizer");
          yield* worker.drain();
          assert.lengthOf(turns, 3);
          assert.equal(turns[2]!.turn.message.text, "/implement rename the tokenizer");
          yield* finishTurn(turns[2]!, slash.sequence);
          yield* send("follow-performed-slash-work", "Continue from the slash command.");
          yield* worker.drain();
          assert.lengthOf(turns, 4);
          assert.equal(
            turns[3]!.turn.providerThread.nativeThreadRef?.nativeId,
            turns[2]!.turn.providerThread.nativeThreadRef?.nativeId,
          );
          assert.notInclude(
            turns[3]!.turn.message.text,
            "Continuity checkpoint for the same conversation",
          );
          return;
        }
        if (scenario === "manual-upgrade" || scenario === "manual-then-compact") {
          yield* useLegacyCheckpoint(compacted, compacted.runs.at(-1)!.id);
        }
        if (scenario === "manual-then-compact") {
          yield* send("repeat-manual-checkpoint", "/compact");
          yield* worker.drain();
          yield* send("third-manual-checkpoint", "/compact");
          yield* worker.drain();
          assert.lengthOf(turns, 2);
          assert.equal(calls, 2);
        }
        const continuedResult = yield* send(
          "after-manual-checkpoint",
          "Continue with the documentation.",
        );
        yield* worker.drain();
        assert.lengthOf(turns, 3);
        const continued = turns[2]!.turn;
        assert.notEqual(
          continued.providerThread.nativeThreadRef?.nativeId,
          retry.providerThread.nativeThreadRef?.nativeId,
        );
        assert.include(continued.message.text, "Hold the PR until the documentation is ready.");
        if (scenario === "ready") assertEvidence(continued.message.text);
        assert.include(continued.message.text, "without changing the public format");
        assert.notInclude(continued.message.text, "Obsolete report.");
        assert.equal(
          (continued.message.text.match(/Continuity checkpoint for the same conversation/g) ?? [])
            .length,
          1,
        );
        yield* finishTurn(turns[2]!, continuedResult.sequence);
        yield* send("after-checkpoint-accepted", "Check the final documentation.");
        yield* worker.drain();
        assert.lengthOf(turns, 4);
        assert.equal(
          turns[3]!.turn.providerThread.nativeThreadRef?.nativeId,
          continued.providerThread.nativeThreadRef?.nativeId,
        );
        assert.notInclude(
          turns[3]!.turn.message.text,
          "Continuity checkpoint for the same conversation",
        );
      }).pipe(Effect.provide(runtime));
    }),
);

it.effect.each([
  { scenario: "warm", compactedBy: "native" },
  { scenario: "warm-idle", compactedBy: "native" },
  { scenario: "expires-before-start", compactedBy: "auxiliary" },
  { scenario: "expired", compactedBy: "auxiliary" },
  { scenario: "unknown-expiry", compactedBy: "auxiliary" },
  { scenario: "main-model-limited", compactedBy: "auxiliary" },
  { scenario: "no-native-compaction", compactedBy: "auxiliary" },
  { scenario: "limited-while-compacting", compactedBy: "native-then-auxiliary" },
  { scenario: "no-auxiliary-model", compactedBy: "native" },
  // Codex reports no expiry, so its sign-in decides how long the cache is taken to last.
  { scenario: "codex-recent", compactedBy: "native", codex: "chatgpt", idleMinutes: 59 },
  { scenario: "codex-old", compactedBy: "auxiliary", codex: "chatgpt", idleMinutes: 61 },
  { scenario: "codex-api-key", compactedBy: "auxiliary", codex: "apiKey", idleMinutes: 31 },
  // An unknown sign-in gets the five-minute default.
  { scenario: "default-recent", compactedBy: "native", codex: "gcp", idleMinutes: 4 },
  { scenario: "default-old", compactedBy: "auxiliary", codex: "gcp", idleMinutes: 6 },
  { scenario: "codex-model-changed", compactedBy: "auxiliary", codex: "chatgpt", idleMinutes: 1 },
  { scenario: "codex-compacted", compactedBy: "auxiliary", codex: "chatgpt", idleMinutes: 1 },
  {
    scenario: "codex-reported-longer",
    compactedBy: "native",
    codex: "chatgpt",
    idleMinutes: 90,
    reportedMinutes: 120,
  },
  {
    scenario: "codex-reported-shorter",
    compactedBy: "auxiliary",
    codex: "chatgpt",
    idleMinutes: 20,
    reportedMinutes: 10,
  },
] as const)("compacts a $scenario thread with the $compactedBy model", (test) =>
  Effect.gen(function* () {
    const { scenario, compactedBy } = test;
    const codexAuth = "codex" in test ? test.codex : undefined;
    const reportedMinutes =
      "reportedMinutes" in test
        ? test.reportedMinutes
        : codexAuth || scenario === "unknown-expiry"
          ? undefined
          : 60;
    const threadId = ThreadId.make(`thread:compact:${scenario}`);
    const driver = ProviderDriverKind.make(codexAuth ? "codex" : "claudeAgent");
    const instanceId = ProviderInstanceId.make(driver);
    const modelSelection = { instanceId, model: codexAuth ? "gpt-6.3-astra" : "claude-opus-5-6" };
    const provider: ServerProvider = {
      instanceId,
      driver,
      enabled: true,
      installed: true,
      version: "1",
      status: "ready",
      auth: { status: "authenticated", type: codexAuth },
      checkedAt: "2027-01-01T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    };
    const layerProviders = Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (empty) =>
        ProviderRegistry.ProviderRegistry.of({
          ...empty,
          getProviders: Effect.succeed(codexAuth ? [provider] : []),
        }),
      ),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
    const auxiliary = {
      instanceId: ProviderInstanceId.make("checkpoint-model"),
      model: "test-writer",
    };
    const cwd = yield* checkpointWorkspace("warm-cache-compaction");
    const turns: McpToolkitSupport.ScriptedStartedTurn[] = [];
    const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId,
      driver,
      model: modelSelection.model,
      cwd,
      turns,
      capabilities: ClaudeProviderCapabilities,
    });
    let nativeCompactions = 0;
    let auxiliaryCalls = 0;
    let sweep: Effect.Effect<void> = Effect.void;
    const scheduler = Layer.succeed(Scheduler.Scheduler, {
      register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
        Effect.gen(function* () {
          const context = yield* Effect.context<R>();
          sweep = work.pipe(Effect.provideContext(context), Effect.orDie);
        }),
    });
    const runtime = ProviderReplayHarness.layerWithRegistry(
      { name: "warm-cache-compaction" },
      ProviderAdapterRegistry.layerSingle({
        ...adapter,
        openSession: (input) =>
          adapter.openSession(input).pipe(
            Effect.map((session) => ({
              ...session,
              ...(scenario === "no-native-compaction"
                ? {}
                : {
                    compactThread: (turn: Parameters<typeof session.startTurn>[0]) =>
                      Effect.suspend(() => {
                        nativeCompactions++;
                        return session.startTurn(turn);
                      }),
                  }),
            })),
          ),
      }),
      {
        runEffectWorker: false,
        settings: {
          threadCompactionModelSelection: scenario === "no-auxiliary-model" ? null : auxiliary,
          textGenerators: {
            [auxiliary.instanceId]: {
              kind: "openaiCompatible" as const,
              baseUrl: "https://example.test/v1",
              apiKey: "",
              enabled: true,
            },
          },
        },
        textGeneration: {
          generateThreadCheckpoint: ({ modelSelection: selected, prompt }) =>
            Effect.sync(() => {
              auxiliaryCalls++;
              assert.deepEqual(selected, auxiliary);
              const source = prompt.match(/"id":"(c\d+s\d+)"/)?.[1];
              assert.isDefined(source);
              return {
                entries: [
                  { section: "goal" as const, text: "Fix the parser.", sources: [source!] },
                ],
              };
            }),
        },
      },
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* Layer.build(UsageLimitRecoveryWorker.layer.pipe(Layer.provide(scheduler)));
      const now = yield* DateTime.now;
      const after = (minutes: number) => DateTime.formatIso(DateTime.add(now, { minutes }));
      const limit = {
        class: "usage_limit" as const,
        message: "Window exhausted",
        code: null,
        retryable: null,
        resetAt: after(180),
      };
      const waitFor = (sequence: number, accept: (event: OrchestrationV2DomainEvent) => boolean) =>
        Stream.runHead(orchestrator.streamDomainEventsFrom(sequence).pipe(Stream.filter(accept)));
      const endTurn = Effect.fnUntraced(function* (sequence: number, failed: boolean) {
        const { turn, events } = turns.at(-1)!;
        const started = yield* waitFor(
          sequence,
          (event) => event.type === "provider-turn.updated" && event.runId === turn.runId,
        );
        assert(started._tag === "Some" && started.value.type === "provider-turn.updated");
        const providerTurn = started.value.payload;
        if (turns.length === 1)
          yield* Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            threadId,
            providerTurn: {
              ...providerTurn,
              model: modelSelection.model,
              tokenUsage: {
                usedTokens: 210_000,
                maxTokens: 1_000_000,
                updatedAt: DateTime.formatIso(now),
                ...(reportedMinutes === undefined
                  ? {}
                  : {
                      promptCacheExpiresAt: after(reportedMinutes),
                      promptCacheModel: modelSelection.model,
                    }),
              },
            },
          });
        const terminal = {
          type: "turn.terminal" as const,
          driver,
          providerThreadId: providerTurn.providerThreadId,
          providerTurnId: providerTurn.id,
          runOrdinal: turn.runOrdinal,
          threadDisposition: "reusable" as const,
        };
        yield* Queue.offer(
          events,
          failed
            ? { ...terminal, status: "failed", failureItemOrdinal: 1, failure: limit }
            : { ...terminal, status: "completed", failure: null },
        );
        yield* waitFor(
          sequence,
          (event) =>
            event.type === "run.updated" &&
            event.runId === turn.runId &&
            event.payload.status === (failed ? "failed" : "completed"),
        );
        yield* worker.drain();
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("compact-create"),
        threadId,
        projectId: ProjectId.make("project:compact"),
        title: "Parser",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const send = (text: string, idle = false) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`send:${text}`),
          threadId,
          messageId: MessageId.make(`send:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          ...(scenario === "codex-model-changed" && text === "/compact"
            ? { modelSelection: { instanceId, model: "gpt-6-luna" } }
            : {}),
          ...(idle
            ? {
                createdBy: "agent",
                creationSource: "server",
                idleCompaction: "beforeCacheExpires",
              }
            : { createdBy: "user", creationSource: "web" }),
        });
      const first = yield* send("Fix the parser.");
      yield* worker.drain();
      const source = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: ["Parser log.\n".repeat(4_000), "The parser tests pass."].map((text, index) =>
          turnItemUpdatedEvent(
            `compact-history-${index}`,
            {
              id: TurnItemId.make(`item:compact-history-${index}`),
              threadId,
              runId: source.id,
              nodeId: source.rootNodeId,
              providerThreadId: source.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              startedAt: now,
              updatedAt: now,
              completedAt: now,
              title: null,
              type: "assistant_message",
              status: "completed",
              ordinal: 4 + index,
              messageId: MessageId.make(`compact-history-${index}`),
              text,
              streaming: false,
            },
            now,
          ),
        ),
      });
      if (scenario === "codex-compacted")
        yield* sink.write({
          events: [
            turnItemUpdatedEvent(
              "compact-earlier",
              {
                id: TurnItemId.make("item:compact-earlier"),
                threadId,
                runId: source.id,
                nodeId: source.rootNodeId,
                providerThreadId: source.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                startedAt: now,
                updatedAt: now,
                completedAt: now,
                title: null,
                type: "compaction",
                driver,
                status: "completed",
                ordinal: 6,
              },
              now,
            ),
          ],
        });
      yield* endTurn(first.sequence, false);

      if ("idleMinutes" in test) yield* TestClock.adjust(`${test.idleMinutes} minutes`);
      if (scenario === "expired") yield* TestClock.adjust("61 minutes");
      if (scenario === "main-model-limited") {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        yield* launches.observe(instanceId, {
          id: TurnItemId.make("limit-seen-by-another-thread"),
          providerThreadId: ProviderThreadId.make("provider-thread:other"),
          startedAt: now,
          updatedAt: now,
          status: "failed",
          failure: limit,
        });
      }
      const compact = yield* send(
        "/compact",
        scenario === "warm-idle" || scenario === "expires-before-start",
      );
      if (scenario === "expires-before-start") yield* TestClock.adjust("61 minutes");
      yield* worker.drain();
      if (nativeCompactions > 0)
        yield* endTurn(compact.sequence, scenario === "limited-while-compacting");
      if (scenario === "limited-while-compacting") {
        assert.equal(auxiliaryCalls, 0);
        yield* sweep;
        yield* worker.drain();
        yield* sweep;
        yield* worker.drain();
      }

      assert.equal(nativeCompactions, compactedBy === "auxiliary" ? 0 : 1);
      assert.equal(auxiliaryCalls, compactedBy === "native" ? 0 : 1);
      const { runs, contextHandoffs, thread } = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        runs.map(({ status }) => status),
        compactedBy === "native-then-auxiliary"
          ? ["completed", "failed", "completed"]
          : ["completed", "completed"],
      );
      assert.equal(
        contextHandoffs.some(({ history }) => history?.checkpoint !== undefined),
        compactedBy !== "native",
      );
      assert.isNotOk(thread.limitRecovery);
    }).pipe(Effect.provide(runtime.pipe(Layer.provide(layerProviders))));
  }),
);
