import {
  isCompactionCommandMessage,
  isListedThreadLineage,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { resolveIdleCompaction, type ServerSettings } from "@t3tools/contracts/settings";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { IdAllocatorV2Derive } from "@t3tools/provider-core/server/IdAllocator";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { IdleCompactionRecords } from "./IdleCompaction.ts";
import { isLocalTopLevel, managedWatchContext } from "./ThreadWatchStore.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

/** Signal of the notice that asks the next turn to start in a fresh session with a handoff. */
export const CONTEXT_ROTATION_SIGNAL = "context-rotation";
/** Signal of the notice that explains a compaction sent at the context limit. */
export const CONTEXT_LIMIT_COMPACTION_SIGNAL = "context-limit-compaction";

// The wire carries no reason of its own (older clients and linked environments must keep
// decoding), so the server-sent `/compact` is recognized by its message id.
const CONTEXT_LIMIT_MESSAGE_PREFIX = "context-compact:";
export const contextLimitCompactionMessageId = (threadId: ThreadId, runId: RunId) =>
  `${CONTEXT_LIMIT_MESSAGE_PREFIX}${threadId}:${runId}`;
export const isContextLimitCompaction = (
  message: Pick<
    OrchestrationV2ConversationMessage,
    "id" | "role" | "text" | "attachments" | "createdBy" | "creationSource"
  >,
): boolean =>
  message.id.startsWith(CONTEXT_LIMIT_MESSAGE_PREFIX) &&
  message.createdBy === "agent" &&
  message.creationSource === "server" &&
  isCompactionCommandMessage(message);

// ProviderCompactionUnsupportedError's persisted message.
const COMPACTION_UNSUPPORTED_TEXT = "does not support /compact";

/**
 * Whether a failed compaction run can never compact this session: the provider refused the
 * command, or its compaction item failed. Transient failures (limits, network, a dead session)
 * wait for the next settled run instead.
 */
export const compactionFailedPermanently = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  items.some(
    (item) =>
      (item.type === "compaction" && item.status === "failed") ||
      (item.type === "error" && item.failure.message.includes(COMPACTION_UNSUPPORTED_TEXT)),
  );

type Run = IdleCompactionRecords["runs"][number];

/** The latest run that started; a removed or steered queued message leaves one that never did. */
export function latestStartedRun(runs: ReadonlyArray<Run>): Run | null {
  return runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<Run | null>(
      (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
      null,
    );
}

/**
 * Mirrors the idleness checks of `idleCompactionWindow`, which stays upstream's, except that any
 * native background work blocks: a rotation replaces the native session that runs it.
 */
function threadIdle(records: IdleCompactionRecords, latestRun: Run, nowMs: number): boolean {
  const { thread, runs, providerThreads, runtimeRequests, turnItems, contextTransfers } = records;
  if (thread.deletedAt !== null || thread.archivedAt !== null) return false;
  if (thread.settledAt !== null || thread.settledOverride === "settled") return false;
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
    return false;
  if (!isListedThreadLineage(thread.lineage)) return false;
  return !(
    runtimeRequests.some((request) => request.status === "pending") ||
    contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === thread.id &&
        transfer.status === "pending",
    ) ||
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems: turnItems.filter(
        (item) => item.type !== "subagent" || item.origin !== "app_owned",
      ),
      activeProviderThreadId: thread.activeProviderThreadId,
    }).length > 0
  );
}

export interface ContextUsageAtLimit {
  readonly usedTokens: number;
  readonly maxTokens: number | null;
}

export type ContextRotationDecision =
  | { readonly type: "none" }
  /** The provider reports no context window, so the ratio cannot be measured. */
  | { readonly type: "unknown_window"; readonly providerThread: OrchestrationV2ProviderThread }
  /** Over the limit: compact when the provider can, otherwise rotate. */
  | {
      readonly type: "over_limit";
      readonly run: OrchestrationV2Run;
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly usage: ContextUsageAtLimit;
    }
  /** The compaction sent at the limit failed; rotate if `compactionFailedPermanently`. */
  | {
      readonly type: "limit_compaction_failed";
      readonly run: OrchestrationV2Run;
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly usage: ContextUsageAtLimit | null;
    };

const NONE: ContextRotationDecision = { type: "none" };

/**
 * What the context-ratio trigger should do for an idle thread whose latest run just settled.
 * Uses only the usage reported by that run, so a provider's own compaction (which reports the
 * smaller context, or a `compaction` item the caller checks) resets it.
 */
export function contextRotationDecision(
  records: IdleCompactionRecords,
  input: {
    readonly threshold: number;
    readonly nowMs: number;
    readonly managedTokens?: number | null;
  },
): ContextRotationDecision {
  const { thread, messages, providerThreads, providerTurns } = records;
  if (
    input.managedTokens === null ||
    (input.managedTokens !== undefined &&
      (!isLocalTopLevel(thread) ||
        runsAreBusy(records) ||
        thread.limitRecovery?.autoResume === true))
  )
    return NONE;
  const latestRun = latestStartedRun(records.runs);
  if (latestRun === null) return NONE;
  const message = messages.find((candidate) => candidate.id === latestRun.userMessageId);
  if (message === undefined) return NONE;
  const failedLimitCompaction = latestRun.status === "failed" && isContextLimitCompaction(message);
  if (
    !failedLimitCompaction &&
    (latestRun.status !== "completed" || isCompactionCommandMessage(message))
  )
    return NONE;
  if (!threadIdle(records, latestRun, input.nowMs)) return NONE;
  const providerThread = providerThreads.find(
    (candidate) => candidate.id === thread.activeProviderThreadId,
  );
  if (
    providerThread === undefined ||
    providerThread.id !== latestRun.providerThreadId ||
    providerThread.providerInstanceId !== thread.providerInstanceId ||
    latestRun.providerInstanceId !== thread.providerInstanceId
  )
    return NONE;
  const turn = providerTurns
    .filter((candidate) => candidate.providerThreadId === providerThread.id)
    .flatMap((candidate) =>
      candidate.tokenUsage === undefined ? [] : [{ ...candidate, usage: candidate.tokenUsage }],
    )
    .toSorted(
      (left, right) => Date.parse(right.usage.updatedAt) - Date.parse(left.usage.updatedAt),
    )[0];
  const usage =
    turn === undefined
      ? null
      : { usedTokens: turn.usage.usedTokens, maxTokens: turn.usage.maxTokens ?? null };
  if (failedLimitCompaction) {
    return { type: "limit_compaction_failed", run: latestRun, providerThread, usage };
  }
  // Usage from an earlier run belongs to a context this run may already have replaced.
  if (usage === null || turn?.runAttemptId !== latestRun.activeAttemptId) return NONE;
  if (usage.maxTokens === null || usage.maxTokens <= 0) {
    return { type: "unknown_window", providerThread };
  }
  const ratioLimit = usage.maxTokens * input.threshold;
  if (input.managedTokens !== undefined) {
    const limit = Math.min(
      input.managedTokens,
      ratioLimit,
      turn?.usage.autoCompactThreshold ?? Infinity,
    );
    if (usage.usedTokens < limit) return NONE;
    const cacheExpiry = turn?.usage.promptCacheExpiresAt;
    if (cacheExpiry !== undefined && Date.parse(cacheExpiry) <= input.nowMs) return NONE;
  } else if (usage.usedTokens < ratioLimit) return NONE;
  return { type: "over_limit", run: latestRun, providerThread, usage };
}

function runsAreBusy(records: IdleCompactionRecords): boolean {
  return records.runs.some(
    (run) =>
      run.status === "queued" ||
      run.status === "preparing" ||
      run.status === "starting" ||
      run.status === "running" ||
      run.status === "waiting" ||
      (run.delegatedCompletion?.disposition === "open" &&
        run.delegatedCompletion.delivery !== null &&
        !records.messages.some(
          (message) => message.id === run.delegatedCompletion?.delivery?.messageId,
        )),
  );
}

export const managedRotationTokens = Effect.fn("ForkContextRotation.managedTokens")(function* (
  thread: IdleCompactionRecords["thread"],
  settings: ServerSettings,
) {
  const tokens = yield* managedWatchContext(thread.id);
  return tokens !== undefined &&
    resolveIdleCompaction(settings, thread.providerInstanceId) === "off"
    ? null
    : tokens;
});

export function contextLimitNotice(
  usage: ContextUsageAtLimit | null,
  action: "compact" | "rotate" | "rotate_after_failed_compaction",
): string {
  const share =
    usage === null || usage.maxTokens === null || usage.maxTokens <= 0
      ? "Context is near the limit"
      : `Context reached ${Math.round((usage.usedTokens / usage.maxTokens) * 100)}% of the window (${usage.usedTokens.toLocaleString("en-US")} of ${usage.maxTokens.toLocaleString("en-US")} tokens)`;
  switch (action) {
    case "compact":
      // The orchestrator drops the command if the thread got busy; the next settled run retries.
      return `${share}. Compacting once the thread is idle.`;
    case "rotate":
      return `${share}. This provider cannot compact, so the next turn continues in a fresh session with a summary of this conversation.`;
    case "rotate_after_failed_compaction":
      return `${share} and the provider could not compact, so the next turn continues in a fresh session with a summary of this conversation.`;
  }
}

/**
 * Whether the turn starting on this provider thread must leave its native session for a fresh one
 * with a handoff, because the context-ratio trigger marked the previous run. A retried start after
 * the replacement opened already runs in the new session.
 */
export const contextRotationRequested = Effect.fn("ForkContextRotation.requested")(
  function* (input: {
    readonly projectionStore: Pick<ProjectionStoreV2Shape, "getTurnItem">;
    readonly derive: Pick<IdAllocatorV2Derive, "runSignalTurnItem">;
    readonly threadId: ThreadId;
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly attempts: ReadonlyArray<Pick<OrchestrationV2RunAttempt, "id" | "nativeThreadId">>;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly runOrdinal: number;
  }) {
    const previous = input.runs.findLast(
      (candidate) =>
        candidate.providerThreadId === input.providerThread.id &&
        candidate.ordinal < input.runOrdinal &&
        candidate.startedAt !== null,
    );
    if (previous === undefined) return false;
    const marker = yield* input.projectionStore
      .getTurnItem({
        threadId: input.threadId,
        itemId: input.derive.runSignalTurnItem({
          runId: previous.id,
          signal: CONTEXT_ROTATION_SIGNAL,
        }),
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (marker === null) return false;
    const nativeThreadId = input.attempts.find(
      (attempt) => attempt.id === previous.activeAttemptId,
    )?.nativeThreadId;
    return (
      nativeThreadId === undefined ||
      nativeThreadId === input.providerThread.nativeThreadRef?.nativeId
    );
  },
);
