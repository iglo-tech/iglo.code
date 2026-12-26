import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { USAGE_LIMIT_MAX_OVERDUE_ARM_MS } from "@t3tools/shared/orchestrationV2ThreadError";
import type * as ProjectionStore from "./ProjectionStore.ts";

// A workflow can borrow an ordinary thread and a person can later use a workflow thread.
// These are the persisted message keys of WorkflowAgentThreads and linked thread_send.
// A linked launch hashes its key, but marks the thread with the first turn's origin.
export function workflowMessage(run: OrchestrationV2Run, launchedByWorkflow: boolean) {
  return (
    (launchedByWorkflow && run.ordinal === 1) ||
    /^workflow:[a-f0-9]{64}$/.test(run.userMessageId) ||
    /^message:mcp:[^:]+:thread-send:workflow%3A[a-f0-9]{64}$/.test(run.userMessageId)
  );
}

export const continuationSource = (run: OrchestrationV2Run) =>
  run.restartContinuationOfRunId ??
  run.usageLimitContinuationOfRunId ??
  run.manualContinuationOfRunId;

export const MAX_OVERDUE_ARM_MS = USAGE_LIMIT_MAX_OVERDUE_ARM_MS;

export function quotaRetryTime(
  candidate: Pick<
    ProjectionStore.ProjectionLimitRecoveryCandidate,
    "usageLimitResetAt" | "limitRecovery" | "snoozedUntil"
  >,
) {
  const resetMs = Date.parse(candidate.usageLimitResetAt ?? candidate.limitRecovery?.resetAt ?? "");
  const snoozeMs = candidate.snoozedUntil ? DateTime.toEpochMillis(candidate.snoozedUntil) : 0;
  return Math.max(resetMs, snoozeMs);
}

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <=
      DateTime.toEpochMillis(
        thread.latestRunCompletedAt ?? thread.latestRunRequestedAt ?? thread.updatedAt,
      )
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    // A per-thread resume of the run a refused continuation retries still applies.
    const resumes =
      autoResume ||
      (recovery?.autoResume === true && recovery.runId === thread.refusedContinuationOfRunId);
    if (!resumes && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume: resumes,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}
