import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2RunStatus,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadTokenUsageSnapshot } from "@t3tools/contracts/providerRuntime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ThreadUsageService from "./ThreadUsageService.ts";

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ThreadUsageService.layer,
).pipe(Layer.provide(SqlitePersistence.layerMemory));

const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "requested-model",
} satisfies ModelSelection;
const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const at = (minutes: number) => DateTime.add(now, { minutes });
const projectId = ProjectId.make("project:usage");

const providerThreadId = (threadId: ThreadId) =>
  ProviderThreadId.make(`provider-thread:${threadId}`);

const addThread = Effect.fn("addThread")(function* (
  name: string,
  options?: { readonly contextUsage?: ThreadTokenUsageSnapshot },
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* store.apply({
    id: EventId.make(`event:${name}:thread`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId,
      title: name,
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
    },
  });
  yield* store.apply({
    id: EventId.make(`event:${name}:provider-thread`),
    type: "provider-thread.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: providerThreadId(threadId),
      appThreadId: threadId,
      driver,
      providerInstanceId,
      providerSessionId: null,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      status: "active",
      firstRunOrdinal: 1,
      ...(options?.contextUsage === undefined ? {} : { contextUsage: options.contextUsage }),
      createdAt: now,
      updatedAt: now,
    },
  });
  return threadId;
});

type TurnUsage = Pick<
  OrchestrationV2ProviderTurn,
  "tokenUsage" | "turnTokenUsage" | "endContextUsage" | "model" | "promptDropped"
>;

const addRun = Effect.fn("addRun")(function* (
  threadId: ThreadId,
  ordinal: number,
  providerTurns: ReadonlyArray<TurnUsage>,
  status: OrchestrationV2RunStatus = "completed",
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const key = `${threadId}:${ordinal}`;
  const runId = RunId.make(`run:${key}`);
  const nodeId = NodeId.make(`node:${key}`);
  const attemptId = RunAttemptId.make(`attempt:${key}`);
  const ended = status === "running" ? null : at(ordinal + 0.5);
  yield* store.apply({
    id: EventId.make(`event:${key}:run`),
    type: "run.created",
    threadId,
    runId,
    nodeId,
    driver,
    providerInstanceId,
    occurredAt: at(ordinal),
    payload: {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId,
      modelSelection,
      providerThreadId: providerThreadId(threadId),
      userMessageId: MessageId.make(`message:${key}`),
      rootNodeId: nodeId,
      activeAttemptId: attemptId,
      status,
      requestedAt: at(ordinal),
      startedAt: at(ordinal),
      completedAt: ended,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  yield* store.apply({
    id: EventId.make(`event:${key}:attempt`),
    type: "run-attempt.created",
    threadId,
    runId,
    nodeId,
    driver,
    occurredAt: at(ordinal),
    payload: {
      id: attemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId: nodeId,
      providerInstanceId,
      providerThreadId: providerThreadId(threadId),
      providerTurnId: null,
      reason: "initial",
      status: ended === null ? "running" : "completed",
      startedAt: at(ordinal),
      completedAt: ended,
    },
  });
  for (const [index, usage] of providerTurns.entries()) {
    const id = ProviderTurnId.make(`turn:${key}:${index}`);
    yield* store.apply({
      id: EventId.make(`event:${key}:turn:${index}`),
      type: "provider-turn.updated",
      threadId,
      nodeId,
      driver,
      occurredAt: at(ordinal),
      payload: {
        id,
        providerThreadId: providerThreadId(threadId),
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef: null,
        ordinal: ordinal * 10 + index,
        status: ended === null ? "running" : "completed",
        startedAt: at(ordinal),
        completedAt: ended,
        ...usage,
      },
    });
  }
});

const counted = (inputTokens: number, outputTokens: number) =>
  ({
    usageScope: "main_agent",
    usageStatus: "complete",
    hasSubagents: false,
    inputTokens,
    cachedInputTokens: inputTokens / 2,
    outputTokens,
  }) as const;

const filled = (usedTokens: number, maxTokens: number | null = 1000) => ({
  usedTokens,
  maxTokens,
  updatedAt: DateTime.formatIso(now),
});

it.effect("reports a thread's turns, summing retries and leaving unknown numbers null", () =>
  Effect.gen(function* () {
    const usage = yield* ThreadUsageService.ThreadUsageService;
    const threadId = yield* addThread("topic");
    yield* addRun(threadId, 1, [
      { turnTokenUsage: counted(100, 10), tokenUsage: filled(110) },
      { turnTokenUsage: counted(200, 20), tokenUsage: filled(220), model: "reported-model" },
    ]);
    // A provider that reports only a session context snapshot, with no window size.
    yield* addRun(threadId, 2, [
      {
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "unavailable",
          hasSubagents: false,
        },
        endContextUsage: { usedTokens: 300 },
      },
    ]);
    yield* addRun(threadId, 3, [{ promptDropped: true, tokenUsage: filled(999) }], "failed");
    yield* addRun(threadId, 4, [{}], "running");
    // Failed before the provider started a turn.
    yield* addRun(threadId, 5, [], "failed");

    const report = Option.getOrThrow(yield* usage.threadUsage({ threadId, turnLimit: 2 }));
    assert.strictEqual(report.omittedTurns, 1);
    assert.deepEqual(
      report.series.map((turn) => [
        turn.turn,
        turn.tokenStatus,
        turn.inputTokens,
        turn.contextUsedTokens,
        turn.contextMaxTokens,
      ]),
      [
        [2, "unavailable", null, 300, null],
        [4, "unavailable", null, null, null],
      ],
    );
    assert.deepEqual(report.totals, {
      turns: 3,
      turnsWithTokens: 1,
      inputTokens: 300,
      cachedInputTokens: 150,
      outputTokens: 30,
    });
    assert.deepEqual(report.latestContext, { usedTokens: 220, maxTokens: 1000, usedPercent: 22 });
    assert.strictEqual(report.growth.measuredTurns, 2);
    assert.isNull(report.growth.ratio);

    const full = Option.getOrThrow(yield* usage.threadUsage({ threadId, turnLimit: 100 }));
    assert.deepInclude(full.series[0], {
      model: "reported-model",
      driver: "codex",
      inputTokens: 300,
      outputTokens: 30,
      contextUsedTokens: 220,
      startedAt: DateTime.formatIso(at(1)),
      completedAt: DateTime.formatIso(at(1.5)),
    });
    assert.strictEqual(full.series[1]!.model, "requested-model");
    assert.isTrue(
      Option.isNone(
        yield* usage.threadUsage({ threadId: ThreadId.make("thread:missing"), turnLimit: 1 }),
      ),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("lists a project's threads with totals, growth and the chosen order", () =>
  Effect.gen(function* () {
    const usage = yield* ThreadUsageService.ThreadUsageService;
    const flat = yield* addThread("flat");
    for (let turn = 1; turn <= 20; turn++) {
      yield* addRun(flat, turn, [{ turnTokenUsage: counted(10, 1), tokenUsage: filled(100) }]);
    }
    // No per-turn report: the active provider thread's snapshot is the latest context.
    const snapshotOnly = yield* addThread("snapshot-only", {
      contextUsage: { usedTokens: 500 },
    });
    yield* addRun(snapshotOnly, 1, [{}]);
    yield* addThread("never-ran");

    const report = yield* usage.projectUsage({ projectId, sort: "contextTokens", limit: 1 });
    assert.strictEqual(report.totalThreads, 2);
    assert.deepEqual(report.totals, {
      turns: 21,
      turnsWithTokens: 20,
      inputTokens: 200,
      cachedInputTokens: 100,
      outputTokens: 20,
    });
    assert.deepEqual(
      report.threads.map((thread) => [thread.threadId, thread.latestContext]),
      [[snapshotOnly, { usedTokens: 500, maxTokens: null, usedPercent: null }]],
    );
    const byGrowth = yield* usage.projectUsage({ projectId, sort: "growthRatio", limit: 10 });
    assert.deepEqual(
      byGrowth.threads.map((thread) => [
        thread.threadId,
        thread.growth.ratio,
        thread.growth.withinTarget,
      ]),
      [
        [flat, 1, true],
        [snapshotOnly, null, null],
      ],
    );
  }).pipe(Effect.provide(layerTest)),
);

const turnsOf = (contexts: ReadonlyArray<number | null>) =>
  contexts.map((contextUsedTokens) => ({ status: "completed" as const, contextUsedTokens }));

it("compares the median of the last 5 measured turns with that of turns 3 to 7", () => {
  // Turns 1-2 are ignored; turns 3-7 have median 100.
  const early = [900, 900, 80, 90, 100, 110, 120];
  assert.isNull(ThreadUsageService.contextGrowth(turnsOf(early)).ratio);
  assert.deepEqual(ThreadUsageService.contextGrowth(turnsOf([...early, 130])), {
    ratio: 1.1,
    baselineMedianTokens: 100,
    recentMedianTokens: 110,
    measuredTurns: 8,
    withinTarget: null,
  });
  const long = (recent: number) =>
    ThreadUsageService.contextGrowth(
      turnsOf([...early, ...Array<number>(8).fill(400), ...Array<number>(5).fill(recent)]),
    );
  assert.deepInclude(long(120), { ratio: 1.2, measuredTurns: 20, withinTarget: true });
  assert.deepInclude(long(121), { ratio: 1.21, withinTarget: false });
});

it("measures only finished turns that reported their context", () => {
  const growth = ThreadUsageService.contextGrowth([
    ...turnsOf([100, null, 100, 100, 100, 100, 100, 100]),
    { status: "rolled_back", contextUsedTokens: 5000 },
    { status: "running", contextUsedTokens: 5000 },
    { status: "interrupted", contextUsedTokens: 100 },
  ]);
  assert.deepInclude(growth, { measuredTurns: 8, ratio: 1 });
});
