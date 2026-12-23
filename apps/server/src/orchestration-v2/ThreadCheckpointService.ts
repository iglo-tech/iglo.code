import {
  ContextHandoffId,
  isCompactionCommandMessage,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2Run,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { historicalMessage, limitCommandOutput } from "@t3tools/provider-core/server/handoffBudget";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as NodeOS from "node:os";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { readInheritedHandoffItems, visibleConversationItems } from "./ContextHandoffService.ts";
import { contextBoundaryOrdinal, isScheduledFreshRun } from "./contextBoundary.ts";
import {
  checkpointDigest,
  checkpointPrompt,
  prepareCheckpointInput,
  validateCheckpoint,
  type CheckpointEvent,
} from "./threadCheckpoint.ts";

type History = NonNullable<OrchestrationV2ContextHandoff["history"]>;
type Checkpoint = History & { readonly checkpoint: NonNullable<History["checkpoint"]> };

interface Candidate {
  readonly id: ThreadId;
  readonly latestRunId: RunId;
  readonly revision: number;
}

interface CheckpointRequest {
  readonly run: OrchestrationV2Run;
  readonly mode: "manual" | "retry";
}

export const ThreadCheckpoints = Context.Reference<{
  readonly preparePaused: (candidates: ReadonlyArray<Candidate>) => Effect.Effect<void>;
  readonly forStart: (
    request: CheckpointRequest,
  ) => Effect.Effect<{ readonly history: Checkpoint; readonly sequence: number } | undefined>;
}>("t3/orchestration-v2/ThreadCheckpoints", {
  defaultValue: () => ({ preparePaused: () => Effect.void, forStart: () => Effect.undefined }),
});

const serialize = (input: unknown) => JSON.stringify(input);

export const preparedThreadCheckpointId = (threadId: ThreadId) =>
  ContextHandoffId.make(`thread-checkpoint:${threadId}`);

const applicable = (run: OrchestrationV2Run) =>
  run.status !== "queued" &&
  run.status !== "rolled_back" &&
  (run.status !== "cancelled" || run.startedAt !== null);

const sourceRead = Effect.fn("ThreadCheckpoints.sourceRead")(function* (
  projections: ProjectionStore.ProjectionStoreV2Shape,
  threadId: ThreadId,
  runId: RunId,
  includeRun: boolean,
) {
  const { thread, runs, attempts, providerThreads, subagents, contextHandoffs } =
    yield* projections.getThreadRecords(threadId, [
      "runs",
      "attempts",
      "providerThreads",
      "subagents",
      "contextHandoffs",
    ]);
  const source = runs.find((run) => run.id === runId);
  if (
    !source ||
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.settledOverride === "settled"
  )
    return;
  const providerThread = providerThreads.find(
    (candidate) => candidate.id === source.providerThreadId,
  );
  if (
    !providerThread ||
    providerThread.nativeThreadRef?.nativeId == null ||
    providerThread.providerInstanceId !== thread.modelSelection.instanceId ||
    thread.activeProviderThreadId !== providerThread.id
  )
    return;
  const prompts = (yield* projections.getThreadRecords(threadId, ["turnItems"], {
    turnItemTypes: ["user_message"],
    turnItemRunIds: runs.filter((run) => run.freshContext === true).map((run) => run.id),
  })).turnItems;
  const boundary = contextBoundaryOrdinal({ runs, turnItems: prompts });
  if (isScheduledFreshRun(source, prompts) || source.ordinal < boundary) return;
  const retained = runs.filter(
    (run) =>
      applicable(run) &&
      run.ordinal >= boundary &&
      (includeRun ? run.ordinal <= source.ordinal : run.ordinal < source.ordinal) &&
      !isScheduledFreshRun(run, prompts),
  );
  const runById = new Map(retained.map((run) => [run.id, run]));
  const items = yield* projections.getHandoffItems(
    threadId,
    [...runById.keys(), ...(boundary === 0 ? [null] : [])],
    { includeToolText: true },
  );
  const inherited = boundary === 0 ? yield* readInheritedHandoffItems(projections, thread) : [];
  const eligible = [
    ...inherited.flatMap((item) => ("unread" in item ? [] : [item])),
    ...visibleConversationItems({ runs, attempts }, items),
  ];
  const events: CheckpointEvent[] = eligible.flatMap((item) => {
    if (item.type === "user_message" && isCompactionCommandMessage({ ...item, role: "user" }))
      return [];
    const historical = historicalMessage(limitCommandOutput(item));
    if (historical === null) return [];
    const run = item.runId === null ? undefined : runById.get(item.runId);
    return [
      {
        ordinal: run?.ordinal ?? 0,
        human: item.type === "user_message" && item.createdBy === "user",
        source: item,
        message: {
          ...historical,
          ...(item.type === "dynamic_tool" &&
          typeof item.input === "string" &&
          typeof item.output === "string"
            ? {
                text: `${item.toolName ?? "Unknown tool"}\nInput: ${item.input}\nResult: ${item.output}`,
              }
            : {}),
          ...(run === undefined ? {} : { runStatus: run.status }),
        },
      },
    ];
  });
  const retainedSubagents = subagents
    .filter((task) => (task.runId === null ? boundary === 0 : runById.has(task.runId)))
    .map((task) => ({
      taskId: task.id,
      childThreadId: task.childThreadId ?? task.remoteChild?.threadId,
      status: task.status,
      delivery: task.completionDelivery,
      title: task.title?.slice(0, 160).toWellFormed(),
    }));
  const fileChanges = new Map<string, string>();
  for (const item of eligible) {
    if (item.type !== "file_change") continue;
    for (const path of item.changes?.length
      ? item.changes.map((change) => change.path)
      : [item.fileName]) {
      fileChanges.delete(path);
      fileChanges.set(path, item.id);
    }
  }
  const state = {
    branch: thread.branch,
    worktree: thread.worktreePath,
    workflow: thread.workflowRun,
    pullRequests: thread.pullRequests?.map((link) => ({
      url: link.url,
      state: link.snapshot?.state,
      checks: link.snapshot?.checksState,
      review: link.snapshot?.reviewDecision,
      watching: link.watch !== undefined,
    })),
    tasks: retainedSubagents,
    files: [...fileChanges].slice(-12),
    queued: runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
  };
  const renderedState = serialize(state);
  const stateSummary =
    Buffer.byteLength(renderedState) <= 2_400
      ? renderedState
      : serialize({
          branch: thread.branch,
          worktree: thread.worktreePath,
          workflow: thread.workflowRun,
          pullRequests: state.pullRequests?.slice(-3),
          tasks: state.tasks.slice(-4),
          files: state.files.slice(-6),
          queued: state.queued.slice(0, 4),
          earlierStatusOmitted: true,
        });
  const stateText =
    Buffer.byteLength(stateSummary) <= 2_400
      ? stateSummary
      : serialize({
          excerpt: stateSummary.slice(0, 512).toWellFormed(),
          earlierStatusOmitted: true,
        });
  const prefix = (through: number) =>
    checkpointDigest(
      events
        .filter((event) => event.ordinal <= through)
        .map(({ message, source }) => [message, DateTime.formatIso(source.updatedAt)]),
    );
  const to = retained.at(-1)?.ordinal;
  if (to === undefined) return;
  return {
    thread,
    source,
    interveningRuns: runs.filter((run) => run.ordinal > source.ordinal && applicable(run)),
    providerThread,
    events,
    contextHandoffs,
    stateText,
    prefix,
    range: { from: Math.max(1, boundary), to },
    fingerprint: checkpointDigest([
      providerThread.id,
      providerThread.nativeThreadRef.nativeId,
      thread.modelSelection,
      boundary,
      to,
      prefix(to),
      state,
    ]),
  };
});

export const layer = Layer.effect(
  ThreadCheckpoints,
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const settings = yield* ServerSettings.ServerSettingsService;
    const generation = yield* TextGeneration.TextGeneration;
    const sink = yield* EventSink.EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const fibers = yield* FiberMap.make<ThreadId>();
    const attempted = new Map<ThreadId, Candidate>();
    const selection = (thread: { readonly projectId: ProjectId }) =>
      settings.getSettings.pipe(
        Effect.map(
          (value) =>
            resolveProjectSettings(value, thread.projectId).settings.threadCompactionModelSelection,
        ),
      );
    const read = Effect.fn("ThreadCheckpoints.read")(function* (
      id: ThreadId,
      runId: RunId,
      include: boolean,
    ) {
      const thread = yield* projections.getThread(id);
      const model = yield* selection(thread);
      if (model === null || (include && model.instanceId === thread.providerInstanceId)) return;
      const sequence = yield* sink.latestSequence({ threadId: id });
      const source = yield* sourceRead(projections, id, runId, include);
      if (source !== undefined && sequence === (yield* sink.latestSequence({ threadId: id })))
        return { ...source, model, sequence };
    });

    const generate = Effect.fn("ThreadCheckpoints.generate")(function* (
      snapshot: NonNullable<Effect.Success<ReturnType<typeof read>>>,
    ) {
      const { contextHandoffs, events, range, stateText, thread, model } = snapshot;
      const previous = contextHandoffs.findLast((handoff) => {
        const checkpoint = handoff.history?.checkpoint;
        return (
          handoff.status === "ready" &&
          checkpoint !== undefined &&
          handoff.coveredRunOrdinals.from === range.from &&
          handoff.coveredRunOrdinals.to <= range.to &&
          checkpoint.prefix === snapshot.prefix(handoff.coveredRunOrdinals.to)
        );
      });
      const input = prepareCheckpointInput(
        events,
        previous?.coveredRunOrdinals.to ?? -1,
        (snapshot.providerThread.contextUsage?.usedTokens ?? 0) >= 24_000,
      );
      if (!input || !generation.generateThreadCheckpoint) return;
      const previousCheckpoint = previous?.history?.checkpoint;
      let entries = previousCheckpoint?.entries ?? [];
      const recentIds = input.recent.map(({ message }) => message.itemId);
      for (const chunk of input.chunks) {
        const allowed = new Set<string>([
          ...recentIds,
          ...entries.flatMap((entry) => entry.sources),
          ...chunk.map((event) => event.id),
        ]);
        const reply = yield* generation.generateThreadCheckpoint({
          cwd: NodeOS.tmpdir(),
          projectId: thread.projectId,
          modelSelection: model,
          prompt: checkpointPrompt({
            previous: entries,
            events: chunk.map((event) => event.line),
            recent: input.recentText,
            state: stateText,
          }),
        });
        if (!validateCheckpoint(reply.entries, allowed)) return;
        entries = reply.entries;
      }
      const currentModel = yield* selection(thread);
      if (currentModel === null || !modelSelectionsEqual(currentModel, model)) return;
      return {
        messages: input.recent.map(({ message }) => message),
        coverage: `Thread ${thread.id}, runs ${range.from}–${range.to}. Read referenced items with thread_read using their item IDs.`,
        omittedItems: 0,
        checkpoint: {
          fingerprint: snapshot.fingerprint,
          prefix: snapshot.prefix(range.to),
          modelSelection: model,
          entries,
          sourceThreads: Object.fromEntries(
            events.flatMap(({ message }) =>
              message.threadId !== thread.id &&
              entries.some((entry) => entry.sources.includes(message.itemId))
                ? [[message.itemId, message.threadId]]
                : [],
            ),
          ),
          originals: input.originals,
          state: stateText,
        },
      } satisfies Checkpoint;
    });

    const prepare = Effect.fn("ThreadCheckpoints.preparePaused")(function* ({
      id,
      latestRunId,
    }: Candidate) {
      const snapshot = yield* read(id, latestRunId, true);
      if (
        !snapshot ||
        snapshot.source.status !== "failed" ||
        (snapshot.thread.limitRecovery?.autoResume !== true &&
          snapshot.thread.workflowRun === undefined)
      )
        return;
      const { contextHandoffs, source, providerThread } = snapshot;
      const handoffId = preparedThreadCheckpointId(id);
      const ready = contextHandoffs.find((handoff) => handoff.id === handoffId);
      const checkpoint = ready?.history?.checkpoint;
      if (
        checkpoint?.fingerprint === snapshot.fingerprint &&
        modelSelectionsEqual(checkpoint.modelSelection, snapshot.model)
      )
        return;
      const history = yield* generate(snapshot);
      if (!history) return;
      const current = yield* read(id, latestRunId, true);
      if (
        !current ||
        current.fingerprint !== snapshot.fingerprint ||
        current.source.status !== "failed"
      )
        return;
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId: id }),
            type: "context-handoff.updated",
            threadId: id,
            runId: source.id,
            occurredAt: now,
            payload: {
              id: handoffId,
              threadId: id,
              targetRunId: source.id,
              fromProviderThreadIds: [providerThread.id],
              toProviderThreadId: providerThread.id,
              coveredRunOrdinals: snapshot.range,
              strategy: "checkpoint_summary",
              status: "pending",
              summaryMessageId: null,
              summaryText: "",
              history,
              createdByProviderInstanceId: snapshot.model.instanceId,
              createdAt: now,
              updatedAt: now,
            },
          },
        ],
      });
    });

    const forStart = Effect.fn("ThreadCheckpoints.forStart")(
      function* ({ run, mode }: CheckpointRequest) {
        const sourceId = mode === "manual" ? run.id : run.usageLimitContinuationOfRunId;
        if (sourceId === undefined || run.freshContext === true) return;
        const snapshot = yield* read(run.threadId, sourceId, mode === "retry");
        if (
          !snapshot ||
          snapshot.interveningRuns.some((other) => other.id !== run.id) ||
          snapshot.providerThread.id !== run.providerThreadId ||
          !modelSelectionsEqual(snapshot.thread.modelSelection, run.modelSelection)
        )
          return;
        if (mode === "manual") {
          const history = yield* generate(snapshot);
          if (history === undefined) return;
          const current = yield* read(run.threadId, sourceId, false);
          if (
            current?.fingerprint === snapshot.fingerprint &&
            modelSelectionsEqual(current.model, snapshot.model)
          )
            return { history, sequence: current.sequence };
          return;
        }
        const stored = snapshot.contextHandoffs.find(
          (handoff) =>
            handoff.id === preparedThreadCheckpointId(run.threadId) &&
            handoff.targetRunId === sourceId,
        );
        const history = stored?.history;
        if (
          history?.checkpoint?.fingerprint === snapshot.fingerprint &&
          modelSelectionsEqual(history.checkpoint.modelSelection, snapshot.model)
        )
          return {
            history: { ...history, checkpoint: history.checkpoint },
            sequence: snapshot.sequence,
          };
      },
      (effect) =>
        effect.pipe(
          Effect.timeoutOption("90 seconds"),
          Effect.map((result) => (result._tag === "Some" ? result.value : undefined)),
          Effect.orElseSucceed(() => undefined),
        ),
    );

    return {
      preparePaused: Effect.fn("ThreadCheckpoints.schedulePaused")(function* (
        candidates: ReadonlyArray<Candidate>,
      ) {
        const pending = new Map(candidates.map((candidate) => [candidate.id, candidate]));
        for (const [id, attempt] of attempted) {
          const current = pending.get(id);
          if (current?.latestRunId === attempt.latestRunId && current.revision === attempt.revision)
            continue;
          attempted.delete(id);
          if (current === undefined) yield* FiberMap.remove(fibers, id);
        }
        for (const candidate of candidates) {
          if (attempted.has(candidate.id)) continue;
          attempted.set(candidate.id, candidate);
          yield* FiberMap.run(
            fibers,
            candidate.id,
            prepare(candidate).pipe(Effect.timeoutOption("4 minutes"), Effect.ignore),
          );
        }
      }),
      forStart,
    };
  }),
);
