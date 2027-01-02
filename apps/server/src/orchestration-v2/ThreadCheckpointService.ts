import {
  ContextHandoffId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isCompactionCommandMessage,
  isDeliveredProviderTurn,
  orchestrationV2SubagentDisplayStatus,
  type OrchestrationV2Subagent,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { resolveTextGenerationSelectionEnabled } from "@t3tools/contracts/settings";
import { ContextHandoffTaskStatusError } from "@t3tools/provider-core/server/failure";
import { subagentHoldsCompletion } from "@t3tools/provider-core/server/subagentProjection";
import { historicalMessage, limitCommandOutput } from "@t3tools/provider-core/server/handoffBudget";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as NodeOS from "node:os";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  attachedContext,
  withContextSources,
  readInheritedHandoffItems,
  visibleConversationItems,
} from "./ContextHandoffService.ts";
import { contextBoundaryOrdinal, isScheduledFreshRun } from "./contextBoundary.ts";
import {
  checkpointDigest,
  checkpointVersion,
  maxCheckpointInputBytes,
  checkpointPrompt,
  prepareCheckpointInput,
  fitCheckpoint,
  type CheckpointEvent,
} from "./threadCheckpoint.ts";

import { quotaRetryTime } from "./usageLimitRecovery.ts";

const CHECKPOINT_EXCERPT_CHARS = 2_000;

type History = NonNullable<OrchestrationV2ContextHandoff["history"]>;
type Checkpoint = History & { readonly checkpoint: NonNullable<History["checkpoint"]> };

interface Candidate {
  readonly id: ThreadId;
  readonly latestRunId: RunId;
  readonly revision: number;
  readonly resumeAtMs: number;
}

interface CheckpointRequest {
  readonly run: OrchestrationV2Run;
  readonly mode: "manual" | "retry";
  readonly prepared?: Checkpoint;
}

export const ThreadCheckpoints = Context.Reference<{
  /** Undefined leaves `/compact` to the thread's provider, as when its prompt cache is warm. */
  readonly prepareManual: (
    run: OrchestrationV2Run,
    canCompactNatively: Effect.Effect<boolean>,
  ) => Effect.Effect<Checkpoint | undefined>;
  readonly rebuildLegacy: (
    handoff: OrchestrationV2ContextHandoff,
  ) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffTaskStatusError>;
  readonly refreshDelivery: (
    threadId: ThreadId,
    handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2ContextHandoff>, ContextHandoffTaskStatusError>;
  readonly preparePaused: (candidates: ReadonlyArray<Candidate>) => Effect.Effect<void>;
  readonly forStart: (
    request: CheckpointRequest,
  ) => Effect.Effect<{ readonly history: Checkpoint; readonly sequence: number } | undefined>;
}>("t3/orchestration-v2/ThreadCheckpoints", {
  defaultValue: () => ({
    prepareManual: () => Effect.undefined,
    preparePaused: () => Effect.void,
    rebuildLegacy: Effect.succeed,
    refreshDelivery: (_threadId, handoffs) => Effect.succeed(handoffs),
    forStart: () => Effect.undefined,
  }),
});

const serialize = (input: unknown) => JSON.stringify(input);

export const preparedThreadCheckpointId = (threadId: ThreadId) =>
  ContextHandoffId.make(`thread-checkpoint:${threadId}`);

export const canSupersedeManualCheckpoint = (
  source: OrchestrationV2Run,
  later: OrchestrationV2Run,
  compactionIds: ReadonlySet<string>,
) =>
  later.providerThreadId === source.providerThreadId &&
  later.status !== "rolled_back" &&
  !compactionIds.has(later.userMessageId) &&
  runRanAfter(later, source);

const applicable = (run: OrchestrationV2Run) =>
  run.status !== "queued" &&
  run.status !== "rolled_back" &&
  (run.status !== "cancelled" || run.startedAt !== null);

const heldTask = (task: OrchestrationV2Subagent) =>
  task.status === "idle" && task.origin === "app_owned" && task.completedAt === null;

const liveTask = (task: OrchestrationV2Subagent) =>
  subagentHoldsCompletion(task) || task.parked === true || heldTask(task);

function liveState(
  {
    thread,
    runs,
    subagents,
  }: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "subagents">,
  { from }: OrchestrationV2ContextHandoff["coveredRunOrdinals"],
  files: ReadonlyArray<readonly [string, string]>,
) {
  const coveredIds = new Set(runs.filter(({ ordinal }) => ordinal >= from).map(({ id }) => id));
  const taskIdentity = (task: (typeof subagents)[number]) => ({
    taskId: task.id,
    childThreadId: task.childThreadId ?? task.remoteChild?.threadId,
    childEnvironmentId: task.remoteChild?.environmentId,
    status: orchestrationV2SubagentDisplayStatus(task),
    ...(heldTask(task) ? { held: true } : {}),
  });
  const active = subagents.filter(liveTask);
  const settled = subagents
    .filter(
      (task) => !liveTask(task) && (task.runId === null ? from <= 1 : coveredIds.has(task.runId)),
    )
    .toSorted((a, b) => DateTime.Order(b.updatedAt, a.updatedAt));
  const essentials = {
    branch: thread.branch,
    worktree: thread.worktreePath,
    workflow: thread.workflowRun,
  };
  const maxStateBytes = 3_200;
  const taskLimit = maxStateBytes - Buffer.byteLength(serialize(essentials)) - 530;
  const tasks: Array<ReturnType<typeof taskIdentity> & { title?: string; delivery?: string }> =
    active.map(taskIdentity);
  let taskBytes = Buffer.byteLength(serialize(tasks));
  if (taskBytes > taskLimit) return;
  for (const task of settled) {
    const identity = taskIdentity(task);
    const detailed = {
      ...identity,
      ...(task.title ? { title: task.title.slice(0, 100).toWellFormed() } : {}),
      ...(task.completionDelivery ? { delivery: task.completionDelivery } : {}),
    };
    const entry =
      taskBytes + Buffer.byteLength(serialize(detailed)) + 1 <= taskLimit ? detailed : identity;
    const cost = Buffer.byteLength(serialize(entry)) + 1;
    if (taskBytes + cost > taskLimit) continue;
    tasks.push(entry);
    taskBytes += cost;
  }
  const state = {
    pullRequests: thread.pullRequests?.map((link) => ({
      url: link.url,
      state: link.snapshot?.state,
      checks: link.snapshot?.checksState,
      review: link.snapshot?.reviewDecision,
      watching: link.watch !== undefined,
    })),
    tasks,
    files,
    queued: runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
  };
  const budgetedState: Record<string, unknown> = {
    ...essentials,
    tasks: state.tasks,
    ...(tasks.length < active.length + settled.length
      ? { tasksOmitted: active.length + settled.length - tasks.length }
      : {}),
  };
  const optionalSectionBytes = Math.min(
    430,
    Math.max(
      0,
      Math.floor((maxStateBytes - Buffer.byteLength(serialize(budgetedState)) - 180) / 3),
    ),
  );
  for (const [section, values] of Object.entries({
    pullRequests: state.pullRequests ?? [],
    queued: state.queued,
    files: state.files,
  })) {
    const included: unknown[] = [];
    let remaining = optionalSectionBytes;
    for (const value of section === "queued" ? values : values.toReversed()) {
      const cost = Buffer.byteLength(serialize(value)) + 1;
      if (cost > remaining) continue;
      included.push(value);
      remaining -= cost;
    }
    budgetedState[section] = included;
    if (included.length < values.length)
      budgetedState[`${section}Omitted`] = values.length - included.length;
  }
  return serialize(budgetedState);
}

const sourceRead = Effect.fn("ThreadCheckpoints.sourceRead")(function* (
  projections: ProjectionStore.ProjectionStoreV2Shape,
  threadId: ThreadId,
  runId: RunId,
  includeRun: boolean,
  attachmentsDir: string,
) {
  const { thread, runs, attempts, providerThreads, subagents, contextHandoffs, runtimeRequests } =
    yield* projections.getThreadRecords(threadId, [
      "runs",
      "attempts",
      "runtimeRequests",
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
  const decisions = new Map(
    runtimeRequests.flatMap((request) =>
      request.status === "resolved" && request.decision
        ? [[request.id, request.decision] as const]
        : [],
    ),
  );
  const compactionIds = new Set<string>();
  const events: CheckpointEvent[] = eligible.flatMap((item) => {
    if (item.type === "user_message" && isCompactionCommandMessage({ ...item, role: "user" })) {
      compactionIds.add(item.messageId);
      return [];
    }
    const decision = item.type === "approval_request" ? decisions.get(item.requestId) : undefined;
    const input = withContextSources(item, attachmentsDir);
    const historical =
      item.type === "approval_request" && decision !== undefined
        ? {
            itemId: item.id,
            threadId: item.threadId,
            runId: item.runId,
            providerThreadId: item.providerThreadId,
            role: "assistant" as const,
            status: item.status,
            kind: item.type,
            text: serialize({
              historicalDecision: decision,
              kind: item.requestKind,
              option: item.options?.find((option) => option.decision === decision),
              appName: item.appName,
              branch: item.pushHooks?.branch,
              prompt: item.prompt,
              reason: item.reason,
            }),
          }
        : historicalMessage(limitCommandOutput(input));
    if (historical === null) return [];
    const attached = attachedContext(item, CHECKPOINT_EXCERPT_CHARS);
    const run = item.runId === null ? undefined : runById.get(item.runId);
    const automatedRetryPrompt =
      item.type === "user_message" &&
      run?.usageLimitContinuationOfRunId !== undefined &&
      run.userMessageId === item.messageId;
    return [
      {
        ordinal: run?.ordinal ?? 0,
        human:
          item.type === "user_message" &&
          item.createdBy === "user" &&
          item.scheduledTaskId === undefined &&
          !automatedRetryPrompt,
        ...(input.type === "user_message" && input.text !== historical.text
          ? { automatedBody: input.text }
          : {}),
        ...(attached === undefined
          ? {}
          : {
              attached: [attached.attachedComments, attached.attachedExcerpts].filter(
                (part) => part !== undefined,
              ),
            }),
        updatedAt: item.updatedAt,
        message: {
          ...historical,
          ...(item.type === "dynamic_tool" && typeof item.output === "string"
            ? {
                text: `${item.toolName ?? "Unknown tool"}\nInput: ${item.input ?? "unavailable"}\nResult: ${item.output}`,
              }
            : {}),
          ...(run === undefined ? {} : { runStatus: run.status }),
          ...(automatedRetryPrompt ? { usageLimitResume: true } : {}),
        },
      },
    ];
  });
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
  const prefix = (through: number) =>
    checkpointVersion +
    checkpointDigest(
      events
        .filter((event) => event.ordinal <= through)
        .map(({ human, message, updatedAt }) => [human, message, DateTime.formatIso(updatedAt)]),
    );
  const to = retained.at(-1)?.ordinal;
  if (to === undefined) return;
  const range = { from: Math.max(1, boundary), to };
  const files = [...fileChanges].filter(([path]) => Buffer.byteLength(path) <= 360).slice(-12);
  return {
    thread,
    source,
    runById,
    attempts,
    compactionIds,
    interveningRuns: runs.filter((run) => run.ordinal > source.ordinal && applicable(run)),
    providerThread,
    events,
    unreadInherited: inherited.filter((item) => "unread" in item).length,
    contextHandoffs,
    stateText: liveState({ thread, runs, subagents }, range, files),
    files,
    prefix,
    range,
    fingerprint: checkpointDigest([
      providerThread.id,
      providerThread.nativeThreadRef.nativeId,
      thread.modelSelection,
      boundary,
      to,
      prefix(to),
      thread.projectId,
      thread.branch,
      thread.worktreePath,
      thread.workflowRun,
    ]),
  };
});

function sourceCopies(
  input: NonNullable<ReturnType<typeof prepareCheckpointInput>>,
  threadId: ThreadId,
) {
  return {
    originals: input.originals,
    originalItemIds: [...input.reserved],
    retryPositions: input.retryPositions,
    humanSources: input.humanSources,
    ...(input.humanSourcesToPage > 0
      ? { humanSourcesPage: { threadId, count: input.humanSourcesToPage } }
      : {}),
  };
}

export const layer = Layer.effect(
  ThreadCheckpoints,
  Effect.gen(function* () {
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const settings = yield* ServerSettings.ServerSettingsService;
    const generation = yield* TextGeneration.TextGeneration;
    const sink = yield* EventSink.EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const fibers = yield* FiberMap.make<ThreadId>();
    const generationSlots = yield* Semaphore.make(2);
    const attempted = new Map<ThreadId, string>();
    const target = (value: Effect.Success<typeof settings.getSettings>, projectId: ProjectId) => {
      const model = resolveProjectSettings(value, projectId).settings
        .threadCompactionModelSelection;
      if (!model || !resolveTextGenerationSelectionEnabled(value, projectId, model.instanceId))
        return;
      const instance = value.providerInstances[model.instanceId];
      const generator = value.textGenerators[model.instanceId];
      const key = checkpointDigest([
        model,
        instance?.driver,
        instance?.config,
        instance?.environment,
        generator && [generator.kind, generator.baseUrl, generator.apiKey],
      ]);
      return { model, key };
    };
    const selection = (thread: { readonly projectId: ProjectId }) =>
      Effect.map(settings.getSettings, (value) => target(value, thread.projectId));
    const cacheWarmAt = (threadId: ThreadId, sourceRunId: RunId, resumeAtMs: number) =>
      projections.getPromptCacheExpiry(threadId, sourceRunId).pipe(
        Effect.map((expiry) => expiry !== undefined && expiry > resumeAtMs),
        Effect.orElseSucceed(() => false),
      );
    const read = Effect.fn("ThreadCheckpoints.read")(function* (
      id: ThreadId,
      runId: RunId,
      include: boolean,
    ) {
      const sequenceAtRead = yield* sink.latestSequence({ threadId: id });
      const thread = yield* projections.getThread(id);
      const selected = yield* selection(thread);
      if (selected === undefined) return;
      const { model, key } = selected;
      if (include && model.instanceId === thread.providerInstanceId) {
        yield* Effect.logDebug("Thread checkpoint skipped", {
          threadId: id,
          runId,
          reason: "same-instance",
        });
        return;
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const sequence =
          attempt === 0 ? sequenceAtRead : yield* sink.latestSequence({ threadId: id });
        const source = yield* sourceRead(projections, id, runId, include, attachmentsDir);
        if (
          sequence === (yield* sink.latestSequence({ threadId: id })) &&
          source?.thread.projectId === thread.projectId &&
          (!include || source.thread.providerInstanceId !== model.instanceId)
        )
          return { ...source, model, key, sequence };
      }
    });

    const generate = Effect.fn("ThreadCheckpoints.generate")(function* (
      snapshot: NonNullable<Effect.Success<ReturnType<typeof read>>>,
      paused?: {
        readonly progress: Checkpoint | undefined;
        readonly save: (history: Checkpoint) => Effect.Effect<boolean>;
        readonly mayPrepare: Effect.Effect<boolean>;
      },
    ) {
      const { contextHandoffs, events, range, stateText, thread, model } = snapshot;
      // A dropped prompt leaves the pending checkpoint for the next turn.
      // Turn start would discard another manual or quota checkpoint.
      for (const handoff of contextHandoffs) {
        if (
          handoff.status !== "ready" ||
          handoff.toProviderThreadId !== snapshot.providerThread.id ||
          handoff.delivery !== undefined ||
          !handoff.history?.checkpoint
        )
          continue;
        const source = snapshot.runById.get(handoff.targetRunId);
        if (!source) continue;
        if (source.status !== "completed") return;
        const later = Array.from(snapshot.runById.values()).filter((candidate) =>
          canSupersedeManualCheckpoint(source, candidate, snapshot.compactionIds),
        );
        if (later.some((candidate) => candidate.status === "completed")) continue;
        const ids = new Set(later.map((candidate) => candidate.id));
        const providerTurnAttemptIds = snapshot.attempts
          .filter((attempt) => ids.has(attempt.runId))
          .map((attempt) => attempt.id);
        if (providerTurnAttemptIds.length === 0) return;
        const { providerTurns } = yield* projections.getThreadRecords(
          thread.id,
          ["providerTurns"],
          { providerTurnAttemptIds },
        );
        if (!providerTurns.some(isDeliveredProviderTurn)) return;
      }
      const previous = contextHandoffs.findLast((handoff) => {
        const checkpoint = handoff.history?.checkpoint;
        return (
          handoff.status === "ready" &&
          checkpoint?.selectionKey === snapshot.key &&
          checkpoint.nextChunk === undefined &&
          handoff.coveredRunOrdinals.from === range.from &&
          handoff.coveredRunOrdinals.to <= range.to &&
          checkpoint.prefix === snapshot.prefix(handoff.coveredRunOrdinals.to)
        );
      });
      const input = prepareCheckpointInput(
        events,
        previous?.history === undefined
          ? undefined
          : {
              through: previous.coveredRunOrdinals.to,
              tail: new Set<string>([
                ...previous.history.messages.map(({ itemId }) => itemId),
                ...(previous.history.checkpoint?.originalItemIds ?? []),
              ]),
            },
        (snapshot.providerThread.contextUsage?.usedTokens ?? 0) >= 24_000,
      );
      const log = (reason: string, chunk?: number, retrying?: boolean) =>
        Effect.logInfo(retrying ? "Thread checkpoint retrying" : "Thread checkpoint skipped", {
          ...(chunk === undefined ? {} : { chunk: chunk + 1, chunks: input?.chunks.length }),
          threadId: thread.id,
          runId: snapshot.source.id,
          reason,
        });
      if (!input) return;
      if (stateText === undefined || !generation.generateThreadCheckpoint) {
        yield* log(
          stateText === undefined ? "active-tasks-exceed-budget" : "unsupported-generator",
        );
        return;
      }
      const progress = paused?.progress;
      const previousCheckpoint = previous?.history?.checkpoint;
      let entries = progress?.checkpoint.entries ?? previousCheckpoint?.entries ?? [];
      const eventIds = new Set<string>(events.map(({ message }) => message.itemId));
      if (eventIds.size !== events.length) {
        yield* log("duplicate-event-id");
        return;
      }
      if (entries.length) {
        const prior = fitCheckpoint(entries, eventIds);
        if (typeof prior === "string") {
          yield* log(`prior-${prior}`);
          return;
        }
      }
      const makeHistory = (nextChunk?: number): Checkpoint => ({
        messages: input.recent.map(({ message }) => message),
        coverage: `Thread ${thread.id}, runs ${range.from}–${range.to}. If available, read referenced items with thread_read using their item IDs. Omitted items count messages without a full verbatim copy in this handoff.`,
        omittedItems: input.omitted + snapshot.unreadInherited,
        omittedItemIds: input.omittedItemIds,
        checkpoint: {
          fingerprint: snapshot.fingerprint,
          prefix: snapshot.prefix(range.to),
          modelSelection: model,
          selectionKey: snapshot.key,
          ...sourceCopies(input, thread.id),
          entries,
          sourceThreads: Object.fromEntries(
            events.flatMap(({ message }) =>
              message.threadId !== thread.id &&
              entries.some((entry) => entry.sources.includes(message.itemId))
                ? [[message.itemId, message.threadId]]
                : [],
            ),
          ),
          files: snapshot.files,
          ...(nextChunk === undefined ? {} : { nextChunk }),
          state: stateText,
        },
      });
      // Bound the extra calls across the entire checkpoint. A retry stays on the failed
      // chunk, and the same fiber owns its backoff even if there is no further quota sweep.
      const delays = [2_000, 8_000];
      let index = progress?.checkpoint.nextChunk ?? 0;
      if (index >= input.chunks.length) return;
      while (index < input.chunks.length) {
        const activeModel = yield* selection(thread);
        if (activeModel?.key !== snapshot.key) return;
        const chunk = input.chunks[index]!;
        const { prompt, sources } = checkpointPrompt({
          chunk: index,
          previous: entries,
          events: chunk.map((event) => event.line),
          recent: input.recentText,
          state: stateText,
        });
        if (Buffer.byteLength(prompt) > maxCheckpointInputBytes) {
          yield* log("prompt-over-budget", index);
          return;
        }
        const reply = yield* generation
          .generateThreadCheckpoint({
            cwd: NodeOS.tmpdir(),
            projectId: thread.projectId,
            modelSelection: model,
            prompt,
          })
          .pipe(Effect.timeout("130 seconds"), Effect.result);
        if (reply._tag === "Failure") {
          const timedOut = reply.failure._tag === "TimeoutError";
          const delay = delays.shift();
          const retrying = delay !== undefined && (timedOut || reply.failure.retryable === true);
          yield* log(
            timedOut
              ? "generator-timeout"
              : (reply.failure.reason ??
                  (reply.failure.retryable ? "generator-transient" : "generator-failed")),
            index,
            retrying,
          );
          if (!retrying) return;
          yield* Effect.sleep(delay);
          if (paused && !(yield* paused.mayPrepare)) return;
          const current = yield* read(thread.id, snapshot.source.id, paused !== undefined);
          if (
            !current ||
            current.fingerprint !== snapshot.fingerprint ||
            current.source.status !== snapshot.source.status ||
            current.interveningRuns.length > 0 ||
            current.key !== snapshot.key ||
            current.stateText === undefined
          )
            return;
          continue;
        }
        const fitted = fitCheckpoint(reply.success.entries, sources);
        if (typeof fitted === "string") {
          yield* log(fitted, index);
          return;
        }
        entries = fitted;
        index++;
        if (paused && index < input.chunks.length && !(yield* paused.save(makeHistory(index)))) {
          yield* log("history-changed");
          return;
        }
      }
      const currentModel = yield* selection(thread);
      if (currentModel?.key !== snapshot.key) return;
      return makeHistory();
    });

    const prepare = Effect.fn("ThreadCheckpoints.preparePaused")(function* ({
      id,
      latestRunId,
    }: Candidate) {
      // The generation slot and individual calls can finish after a reset update.
      const mayPrepare = Effect.gen(function* () {
        const expiry = yield* projections.getPromptCacheExpiry(id, latestRunId);
        const now = yield* DateTime.now;
        const [candidate] = yield* projections.getLimitRecoveryCandidates({
          threadId: id,
          now,
          autoResume: true,
          snooze: false,
          includePendingResumes: true,
        });
        if (
          candidate?.latestRunId !== latestRunId ||
          candidate.limitRecovery?.live === "retry" ||
          (!candidate.limitRecovery?.autoResume && candidate.workflowRun === undefined)
        )
          return false;
        const resumeAtMs = quotaRetryTime(candidate);
        return (
          resumeAtMs > DateTime.toEpochMillis(now) && (expiry === undefined || expiry <= resumeAtMs)
        );
      }).pipe(Effect.orElseSucceed(() => false));
      if (!(yield* mayPrepare)) return;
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
      const matching =
        checkpoint?.fingerprint === snapshot.fingerprint &&
        checkpoint.selectionKey === snapshot.key;
      if (matching && checkpoint.nextChunk === undefined) return;
      const progress =
        matching && ready?.history !== undefined ? { ...ready.history, checkpoint } : undefined;
      const save = Effect.fn("ThreadCheckpoints.savePaused")(
        function* (history: Checkpoint) {
          if (!(yield* mayPrepare)) return false;
          const current = yield* read(id, latestRunId, true);
          if (
            !current ||
            current.fingerprint !== snapshot.fingerprint ||
            current.key !== snapshot.key ||
            current.source.status !== "failed" ||
            current.interveningRuns.length > 0
          )
            return false;
          const now = yield* DateTime.now;
          const written = yield* sink.writeIfRunCurrent({
            threadId: id,
            runId: source.id,
            activeAttemptId: current.source.activeAttemptId,
            expectedStatus: "failed",
            expectedThreadSequence: current.sequence,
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
                  createdAt: ready?.createdAt ?? now,
                  updatedAt: now,
                },
              },
            ],
          });
          return written.committed;
        },
        (effect) =>
          effect.pipe(
            Effect.catch(() =>
              Effect.logDebug("Thread checkpoint save failed", {
                threadId: id,
                runId: source.id,
              }).pipe(Effect.as(false)),
            ),
          ),
      );
      const history = yield* generate(snapshot, { progress, save, mayPrepare });
      if (history && (yield* save(history))) {
        yield* Effect.logDebug("Thread checkpoint ready", { threadId: id, runId: source.id });
      }
    });

    const prepareManual = Effect.fn("ThreadCheckpoints.prepareManual")(
      function* (run: OrchestrationV2Run, canCompactNatively: Effect.Effect<boolean>) {
        if (run.freshContext || run.status !== "starting") return;
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        if ((yield* cacheWarmAt(run.threadId, run.id, nowMs)) && (yield* canCompactNatively)) {
          yield* Effect.logInfo("Thread checkpoint skipped", {
            threadId: run.threadId,
            runId: run.id,
            reason: "native-prompt-cache-warm",
          });
          return;
        }
        const snapshot = yield* read(run.threadId, run.id, false);
        if (
          !snapshot ||
          snapshot.source.status !== "starting" ||
          snapshot.providerThread.id !== run.providerThreadId ||
          !modelSelectionsEqual(snapshot.thread.modelSelection, run.modelSelection)
        )
          return;
        return yield* generate(snapshot).pipe(
          Effect.raceFirst(
            sink
              .stream({
                threadId: run.threadId,
                afterSequence: snapshot.sequence,
                reactor: "lifecycle",
              })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.id === run.id &&
                    (event.payload.status !== "starting" ||
                      event.payload.activeAttemptId !== run.activeAttemptId),
                ),
                Stream.take(1),
                Stream.runDrain,
                Effect.as(undefined),
              ),
          ),
        );
      },
      (effect) =>
        effect.pipe(
          // Up to six chunks plus two retries, each with a two-minute response budget.
          Effect.timeoutOption("18 minutes"),
          Effect.map((result) => (result._tag === "Some" ? result.value : undefined)),
          Effect.orElseSucceed(() => undefined),
        ),
    );

    const forStart = Effect.fn("ThreadCheckpoints.forStart")(
      function* ({ run, mode, prepared }: CheckpointRequest) {
        if (mode === "manual" && !prepared) return;
        const logFallback = (reason: string) =>
          Effect.logInfo("Thread checkpoint fallback", {
            threadId: run.threadId,
            runId: run.id,
            mode,
            reason,
          });
        const sourceId = mode === "manual" ? run.id : run.usageLimitContinuationOfRunId;
        if (sourceId === undefined || run.freshContext === true) return;
        if (mode === "retry") {
          const thread = yield* projections.getThread(run.threadId);
          if (thread.limitRecovery?.runId === sourceId && thread.limitRecovery.live === "retry")
            return;
          const model = yield* selection(thread);
          if (!model) return;
          if (model.model.instanceId === run.providerInstanceId) {
            yield* logFallback("same-instance");
            return;
          }
          const now = yield* DateTime.now;
          const resetMs =
            thread.limitRecovery?.runId === sourceId ? Date.parse(thread.limitRecovery.resetAt) : 0;
          const resumeAtMs = Math.max(
            DateTime.toEpochMillis(now),
            DateTime.toEpochMillis(run.requestedAt),
            Number.isFinite(resetMs) ? resetMs : 0,
          );
          if (yield* cacheWarmAt(run.threadId, sourceId, resumeAtMs)) {
            yield* logFallback("native-prompt-cache-warm");
            return;
          }
          const { contextHandoffs } = yield* projections.getThreadRecords(run.threadId, [
            "contextHandoffs",
          ]);
          if (
            !contextHandoffs.some(
              ({ id, targetRunId, history }) =>
                id === preparedThreadCheckpointId(run.threadId) &&
                targetRunId === sourceId &&
                history?.checkpoint !== undefined &&
                history.checkpoint.nextChunk === undefined,
            )
          ) {
            yield* logFallback("checkpoint-not-ready");
            return;
          }
        }
        const snapshot = yield* read(run.threadId, sourceId, mode === "retry");
        if (
          !snapshot ||
          snapshot.interveningRuns.some((other) => other.id !== run.id) ||
          snapshot.providerThread.id !== run.providerThreadId ||
          !modelSelectionsEqual(snapshot.thread.modelSelection, run.modelSelection)
        ) {
          yield* logFallback("source-changed");
          return;
        }
        if (snapshot.stateText === undefined) {
          yield* logFallback("active-tasks-exceed-budget");
          return;
        }
        const history =
          prepared ??
          snapshot.contextHandoffs.find(
            (handoff) =>
              handoff.id === preparedThreadCheckpointId(run.threadId) &&
              handoff.targetRunId === sourceId,
          )?.history;
        if (
          history?.checkpoint?.nextChunk === undefined &&
          history?.checkpoint?.fingerprint === snapshot.fingerprint &&
          history.checkpoint.selectionKey === snapshot.key
        )
          return {
            history: {
              ...history,
              checkpoint: { ...history.checkpoint, state: snapshot.stateText },
            },
            sequence: snapshot.sequence,
          };
        yield* logFallback("history-or-selection-changed");
      },
      (effect) =>
        effect.pipe(
          Effect.timeoutOption("90 seconds"),
          Effect.map((result) => (result._tag === "Some" ? result.value : undefined)),
          Effect.orElseSucceed(() => undefined),
        ),
    );

    const rebuildLegacy = Effect.fn("ThreadCheckpoints.rebuildLegacy")(function* (
      handoff: OrchestrationV2ContextHandoff,
    ) {
      const { threadId, history } = handoff;
      if (!history?.checkpoint || history.checkpoint.prefix.startsWith(checkpointVersion))
        return handoff;
      // A blocked retry may already own a fresh native session. Restore its
      // source copies without dropping the pending handoff or its attachments.
      const source = yield* sourceRead(
        projections,
        threadId,
        handoff.targetRunId,
        false,
        attachmentsDir,
      ).pipe(Effect.orElseSucceed(() => undefined));
      const input = source && prepareCheckpointInput(source.events, undefined, true);
      if (
        !source ||
        !input ||
        source.range.from !== handoff.coveredRunOrdinals.from ||
        source.range.to > handoff.coveredRunOrdinals.to
      ) {
        return yield* new ContextHandoffTaskStatusError({ reason: "unavailable" });
      }
      const { humanSourcesPage: _oldPage, ...saved } = history.checkpoint;
      const ids = new Set<string>(source.events.map(({ message }) => message.itemId));
      const updated = {
        ...history,
        messages: input.recent.map(({ message }) => message),
        omittedItems: input.omitted + source.unreadInherited,
        omittedItemIds: input.omittedItemIds,
        checkpoint: {
          ...saved,
          ...sourceCopies(input, threadId),
          entries: saved.entries.filter((entry) => entry.sources.every((id) => ids.has(id))),
        },
      };

      return { ...handoff, history: updated };
    });

    const refreshDelivery = Effect.fn("ThreadCheckpoints.refreshDelivery")(
      function* (threadId: ThreadId, handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>) {
        if (!handoffs.some(({ history }) => history?.checkpoint !== undefined)) return handoffs;
        const records = yield* projections
          .getThreadRecords(threadId, ["runs", "subagents"])
          .pipe(Effect.option);
        if (records._tag === "None")
          return yield* new ContextHandoffTaskStatusError({ reason: "unavailable" });
        const refreshed: OrchestrationV2ContextHandoff[] = [];
        for (const handoff of handoffs) {
          const { history } = handoff;
          if (!history?.checkpoint) {
            refreshed.push(handoff);
            continue;
          }
          const state = liveState(
            records.value,
            handoff.coveredRunOrdinals,
            history.checkpoint.files ?? [],
          );
          if (state === undefined)
            return yield* new ContextHandoffTaskStatusError({ reason: "overflow" });
          refreshed.push({
            ...handoff,
            history: { ...history, checkpoint: { ...history.checkpoint, state } },
          });
        }
        return refreshed;
      },
      (effect, threadId) =>
        effect.pipe(
          Effect.tapError(({ reason }) =>
            Effect.logInfo("Thread checkpoint delivery blocked", {
              threadId,
              reason,
            }),
          ),
        ),
    );
    return {
      rebuildLegacy,
      refreshDelivery,
      preparePaused: Effect.fn("ThreadCheckpoints.schedulePaused")(function* (
        candidates: ReadonlyArray<Candidate>,
      ) {
        const pending = new Set(candidates.map(({ id }) => id));
        for (const id of attempted.keys()) {
          if (pending.has(id)) continue;
          attempted.delete(id);
          yield* FiberMap.remove(fibers, id);
        }
        if (candidates.length === 0) return;
        const preferences = yield* settings.getSettings.pipe(Effect.option);
        if (preferences._tag === "None") return;
        for (const candidate of candidates) {
          const thread = yield* projections.getThread(candidate.id).pipe(Effect.option);
          if (thread._tag === "None") continue;
          const {
            projectId,
            providerInstanceId,
            modelSelection,
            branch,
            worktreePath,
            workflowRun,
            activeProviderThreadId,
          } = thread.value;
          const selected = target(preferences.value, projectId);
          if (
            !selected ||
            selected.model.instanceId === providerInstanceId ||
            (yield* cacheWarmAt(candidate.id, candidate.latestRunId, candidate.resumeAtMs))
          ) {
            if (attempted.delete(candidate.id)) yield* FiberMap.remove(fibers, candidate.id);
            continue;
          }
          const key = checkpointDigest([
            candidate.latestRunId,
            candidate.revision,
            selected.key,
            projectId,
            providerInstanceId,
            modelSelection,
            branch,
            worktreePath,
            workflowRun,
            activeProviderThreadId,
          ]);
          if (attempted.get(candidate.id) === key) continue;
          attempted.set(candidate.id, key);
          yield* FiberMap.run(
            fibers,
            candidate.id,
            prepare(candidate).pipe(
              generationSlots.withPermits(1),
              Effect.catch(() =>
                Effect.logInfo("Thread checkpoint skipped", {
                  threadId: candidate.id,
                  runId: candidate.latestRunId,
                  reason: "storage-error",
                }),
              ),
            ),
          );
        }
      }),
      prepareManual,
      forStart,
    };
  }),
);
