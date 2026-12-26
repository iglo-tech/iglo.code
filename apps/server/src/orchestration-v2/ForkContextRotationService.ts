import {
  CommandId,
  MessageId,
  type ProviderThreadId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  IDLE_COMPACTION_TEXT,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import { providerThreadCompacts } from "./ForkCompactionSupport.ts";
import {
  CONTEXT_LIMIT_COMPACTION_SIGNAL,
  CONTEXT_ROTATION_SIGNAL,
  compactionFailedPermanently,
  contextLimitCompactionMessageId,
  contextLimitNotice,
  contextRotationDecision,
  type ContextUsageAtLimit,
  latestStartedRun,
  managedRotationTokens,
} from "./ForkContextRotation.ts";
import { rearmSettledThreads } from "./ForkThreadRearm.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

/**
 * Fork: when an idle run settles at `contextRotationRatio` of the reported window, compacts where
 * the provider can, else marks the run so the next turn starts fresh with a handoff. Decisions read
 * only persisted projections, so startup re-checks recently settled threads.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const backgroundCompactions = yield* BackgroundCompactionService.BackgroundCompactions;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  // Only dedupes the log line; the decision itself never reads memory.
  const reportedUnknownWindow = new Set<ThreadId>();

  const writeNotice = Effect.fn("ForkContextRotationService.writeNotice")(function* (input: {
    readonly run: OrchestrationV2Run;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly signal: string;
    readonly title: string;
    readonly message: string;
  }) {
    const itemId = ids.derive.runSignalTurnItem({ runId: input.run.id, signal: input.signal });
    // One notice per run, so a run is never compacted or rotated twice.
    if ((yield* projections.getTurnItem({ threadId: input.run.threadId, itemId })) !== null) {
      return false;
    }
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: yield* ids.allocate.event({ threadId: input.run.threadId }),
          type: "turn-item.updated",
          threadId: input.run.threadId,
          runId: input.run.id,
          ...(input.run.rootNodeId === null ? {} : { nodeId: input.run.rootNodeId }),
          providerInstanceId: input.run.providerInstanceId,
          occurredAt: now,
          payload: {
            id: itemId,
            threadId: input.run.threadId,
            runId: input.run.id,
            nodeId: input.run.rootNodeId,
            providerThreadId: input.providerThread.id,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            // EventSink allocates the real position, after the run's existing items.
            ordinal: 0,
            status: "completed",
            title: input.title,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "system_notice",
            message: input.message,
            level: "info",
          },
        },
      ],
    });
    return true;
  });

  const rotate = (
    run: OrchestrationV2Run,
    providerThread: OrchestrationV2ProviderThread,
    usage: ContextUsageAtLimit | null,
    action: "rotate" | "rotate_after_failed_compaction",
  ) =>
    writeNotice({
      run,
      providerThread,
      signal: CONTEXT_ROTATION_SIGNAL,
      title: "Context rotation",
      message: contextLimitNotice(usage, action),
    });

  const readRecords = (
    threadId: ThreadId,
    runId: RunId,
    activeProviderThreadIds: ReadonlyArray<ProviderThreadId>,
    managed: boolean,
  ) =>
    projections.getThreadRecords(
      threadId,
      [
        "runs",
        "messages",
        "providerThreads",
        "providerTurns",
        "runtimeRequests",
        "turnItems",
        "contextTransfers",
      ],
      {
        messageRunIds: [runId],
        turnItemStatuses: ["pending", "running", "waiting"],
        // The latest run, and active runs that hold background work.
        runStatuses: managed
          ? ["queued", "preparing", "starting", "running", "waiting", "rolled_back"]
          : ["preparing", "starting", "running", "rolled_back"],
        includeLatestRun: true,
        providerThreadIds: activeProviderThreadIds,
        providerTurnThreadIds: activeProviderThreadIds,
        latestProviderTurnUsageOnly: true,
        runtimeRequestStatuses: ["pending"],
        contextTransferStatuses: ["pending"],
      },
    );

  const check = Effect.fn("ForkContextRotationService.check")(
    function* (threadId: ThreadId, settledRunId: RunId) {
      let runId = settledRunId;
      const current = yield* settings.getSettings;
      const threshold = current.contextRotationRatio;
      if (threshold === null) return;
      const thread = yield* projections.getThread(threadId);
      if (
        !resolveProjectProviderInstanceEnabled(current, thread.projectId, thread.providerInstanceId)
      )
        return;
      const activeProviderThreadIds =
        thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
      // A prepared copy can satisfy /compact. Read eligibility after waiting so a new run
      // that started during preparation also suppresses the old run's notice.
      if (thread.activeProviderThreadId !== null) {
        yield* backgroundCompactions.settled(thread.activeProviderThreadId);
      }
      const managed = (yield* managedRotationTokens(thread, current)) !== undefined;
      let records = yield* readRecords(threadId, runId, activeProviderThreadIds, managed);
      const latest = latestStartedRun(records.runs);
      // A late update for an earlier run replaced the latest run's check, so take it over.
      if (
        latest !== null &&
        latest.id !== runId &&
        (latest.status === "completed" || latest.status === "failed")
      ) {
        runId = latest.id;
        records = yield* readRecords(threadId, runId, activeProviderThreadIds, managed);
      }
      const decide = Effect.fnUntraced(function* (snapshot: typeof records) {
        const managedTokens = yield* managedRotationTokens(snapshot.thread, current);
        return contextRotationDecision(snapshot, {
          threshold,
          nowMs: DateTime.toEpochMillis(yield* DateTime.now),
          ...(managedTokens === undefined ? {} : { managedTokens }),
        });
      });
      let decision = yield* decide(records);
      // A failed capture emits no run.updated. Wait for the effect itself, then check
      // for messages queued during capture before announcing or dispatching /compact.
      if (
        decision.type === "over_limit" &&
        decision.run.id === runId &&
        decision.run.checkpointId === null
      ) {
        yield* outbox.awaitSettled(`effect:checkpoint.capture:${runId}`);
        records = yield* readRecords(threadId, runId, activeProviderThreadIds, managed);
        decision = yield* decide(records);
      }
      switch (decision.type) {
        case "none":
          return;
        case "unknown_window":
          if (!reportedUnknownWindow.has(threadId)) {
            reportedUnknownWindow.add(threadId);
            yield* Effect.logInfo(
              "context rotation unavailable: the provider reports no context window",
              { threadId, driver: decision.providerThread.driver },
            );
          }
          return;
        case "limit_compaction_failed": {
          if (decision.run.id !== runId) return;
          const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
            turnItemRunIds: [runId],
            turnItemTypes: ["error", "compaction"],
          });
          // A transient failure waits for the next settled run to try compacting again.
          if (!compactionFailedPermanently(turnItems)) return;
          yield* rotate(
            decision.run,
            decision.providerThread,
            decision.usage,
            "rotate_after_failed_compaction",
          );
          return;
        }
        case "over_limit": {
          if (decision.run.id !== runId) return;
          // The provider compacted on its own during the run; its next report shows the result.
          const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
            turnItemRunIds: [runId],
            turnItemTypes: ["compaction"],
          });
          if (turnItems.length > 0) return;
          if (!(yield* providerThreadCompacts(sessions, decision.providerThread))) {
            yield* rotate(decision.run, decision.providerThread, decision.usage, "rotate");
            return;
          }
          if (decision.run.modelSelection.model !== records.thread.modelSelection.model) return;
          // Dispatch even when the notice exists: a check cut off after writing it must still
          // compact, and the fixed command id makes a repeat a no-op.
          yield* Effect.uninterruptible(
            writeNotice({
              run: decision.run,
              providerThread: decision.providerThread,
              signal: CONTEXT_LIMIT_COMPACTION_SIGNAL,
              title: "Context limit",
              message: contextLimitNotice(decision.usage, "compact"),
            }).pipe(
              Effect.andThen(
                orchestrator.dispatch({
                  type: "message.dispatch",
                  // Older servers stored successful receipts even when the cache gate skipped /compact.
                  commandId: CommandId.make(`server:context-compact:v2:${threadId}:${runId}`),
                  messageId: MessageId.make(contextLimitCompactionMessageId(threadId, runId)),
                  threadId,
                  text: IDLE_COMPACTION_TEXT,
                  attachments: [],
                  createdBy: "agent",
                  creationSource: "server",
                  // An existing reason, so peers decode it and the orchestrator drops it if busy.
                  idleCompaction: "beforeCacheExpires",
                  dispatchMode: { type: "start_immediately" },
                }),
              ),
            ),
          );
          return;
        }
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("context rotation check skipped", { threadId, cause }),
        ),
      ),
  );

  const start = Effect.fn("ForkContextRotationService.start")(function* () {
    // Keyed by thread: a newer settled run replaces a check still reading the older one.
    const checks = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" &&
        (event.payload.status === "completed" || event.payload.status === "failed")
          ? FiberMap.run(checks, event.threadId, check(event.threadId, event.payload.id))
          : Effect.void,
      ),
    );
    yield* forkParked(rearmSettledThreads(projections, (threadId, run) => check(threadId, run.id)));
  });
  return { start, check };
});
