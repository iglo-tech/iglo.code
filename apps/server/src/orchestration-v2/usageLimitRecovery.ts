import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import {
  type UsageReport,
  usageProbeTime,
  usageReports,
} from "@t3tools/provider-core/server/usageLimits";
import { exhaustedUsageWindow, instanceHubs } from "@t3tools/shared/usageLimits";
import { hubPoolDeadline } from "../usage/UsageLimitSources.ts";
import {
  refusedContinuationRetryAt,
  USAGE_LIMIT_MAX_OVERDUE_ARM_MS,
} from "@t3tools/shared/orchestrationV2ThreadError";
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

export function loginChanged(previous: ServerProvider["auth"], auth: ServerProvider["auth"]) {
  return (
    auth.status === "authenticated" &&
    ((auth.type && previous.type && auth.type !== previous.type) ||
      auth.endpoint !== previous.endpoint ||
      (auth.email && previous.email && auth.email !== previous.email) ||
      (auth.profileId && previous.profileId && auth.profileId !== previous.profileId) ||
      (auth.workspaceId && previous.workspaceId && auth.workspaceId !== previous.workspaceId))
  );
}

export function checkedAt(provider: UsageReport) {
  const probe = provider.partial ? 0 : Date.parse(usageProbeTime(provider, "workspace") ?? "") || 0;
  if (provider.driver === "codex" && provider.auth.workspaceId && provider.usageLimits)
    return probe;
  return Math.max(Date.parse(provider.checkedAt), probe);
}

type Candidate = ProjectionStore.ProjectionLimitRecoveryCandidate;

export const failedAt = (thread: Candidate) =>
  thread.latestRunCompletedAt ?? thread.latestRunRequestedAt ?? thread.updatedAt;

export function resolveLimit(
  thread: Candidate & { readonly latestRunModel: string },
  provider: ServerProvider | undefined,
  sources: readonly UsageLimitSourceSnapshot[],
  nowMs: number,
  switchedAt = 0,
): Candidate {
  const failure = failedAt(thread);
  const stopped = DateTime.toEpochMillis(failure);
  const previous = thread.limitRecovery?.runId === thread.latestRunId ? thread.limitRecovery : null;
  const fallback = Date.parse(thread.usageLimitResetAt ?? "");
  // Never resurrect long-abandoned work on the first successful probe after an upgrade.
  if (!previous && nowMs - (fallback > stopped ? fallback : stopped) > MAX_OVERDUE_ARM_MS)
    return thread;
  if (!provider || (thread.failedProvider && thread.failedProvider !== provider.instanceId))
    return thread;
  const model = thread.latestRunModel;
  const hubs = instanceHubs(provider, sources);
  const switched = switchedAt > stopped;
  const report = usageReports(provider).at(-1);
  const limits = report?.usageLimits;
  let deadline: number | undefined;
  if (switched) deadline = 0;
  else if (hubs.length) deadline = hubPoolDeadline(hubs, provider.driver, model, nowMs, stopped);
  else if (
    report &&
    !report.partial &&
    limits?.windows.length &&
    Date.parse(limits.checkedAt) > stopped &&
    !limits.stale &&
    !limits.unavailable &&
    !provider.usageLimits?.stale &&
    !provider.usageLimits?.unavailable
  ) {
    const window = exhaustedUsageWindow(report, nowMs, model);
    deadline = window ? Date.parse(window.resetsAt ?? "") || Infinity : 0;
  }
  const canProbe =
    hubs.length > 0 ||
    (provider.usageLimits &&
      provider.usageLimits.unavailable?.reason !== "unsupported" &&
      !provider.usageLimits.needsUsageAccess &&
      (!provider.usageLimits.externalUsage || provider.usageLimits.windows.length > 0));
  if (deadline === undefined && (fallback > stopped || !canProbe)) return thread;
  const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
  if (deadline === 0) {
    // A complete, unchanged 'available' reading cannot overrule repeated API refusals.
    if (
      thread.refusals &&
      !switched &&
      previous?.live !== "blocked" &&
      previous?.live !== "cleared"
    ) {
      const retry = refusedContinuationRetryAt(failure, thread.refusals);
      if (retry) return { ...thread, live: "retry", usageLimitResetAt: retry };
      return { ...thread, live: "waiting", usageLimitResetAt: null };
    }
    return {
      ...thread,
      live: "cleared",
      usageLimitResetAt:
        previous?.live === "cleared" ? previous.resetAt : at(Math.max(stopped + 1, nowMs)),
    };
  }
  if (deadline === undefined || !Number.isFinite(deadline))
    return { ...thread, live: "waiting", usageLimitResetAt: null };
  return { ...thread, live: "blocked", usageLimitResetAt: at(deadline) };
}

export function quotaRetryTime(
  candidate: Pick<
    ProjectionStore.ProjectionLimitRecoveryCandidate,
    "usageLimitResetAt" | "limitRecovery" | "snoozedUntil" | "latestRunId" | "live"
  >,
) {
  const armed =
    candidate.limitRecovery?.runId === candidate.latestRunId ? candidate.limitRecovery : null;
  if ((candidate.live ?? armed?.live) === "waiting") return Infinity;
  const resetMs = Date.parse(
    (candidate.live ? candidate.usageLimitResetAt : armed?.resetAt) ??
      candidate.usageLimitResetAt ??
      "",
  );
  const snoozeMs = candidate.snoozedUntil ? DateTime.toEpochMillis(candidate.snoozedUntil) : 0;
  if (armed?.snooze && snoozeMs === Date.parse(armed.resetAt)) return resetMs;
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
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const stopped = DateTime.toEpochMillis(failedAt(thread));
  const recovery = thread.limitRecovery;
  const current = recovery?.runId === thread.latestRunId ? recovery : null;
  const live = thread.live;
  const waiting = live === "waiting";
  const resetAt = waiting ? DateTime.formatIso(failedAt(thread)) : thread.usageLimitResetAt;
  if (!resetAt) return null;
  const resetMs = Date.parse(resetAt);
  if (!Number.isFinite(resetMs) || (!waiting && resetMs <= stopped)) return null;
  if (!current && !waiting && nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const choice = current?.passive ? null : current;
  const resumes =
    choice?.autoResume ??
    (autoResume ||
      (recovery?.autoResume === true && recovery.runId === thread.refusedContinuationOfRunId));
  const sleeps =
    (choice ? choice.snooze === true : snooze) &&
    (waiting || resetMs > nowMs || (!live && choice?.resetAt === resetAt));
  const passive = !choice && !resumes && !sleeps;
  if (passive && !thread.live && !current?.live) return null;
  if (
    !current ||
    current.resetAt !== resetAt ||
    current.live !== live ||
    current.autoResume !== resumes ||
    (current.snooze === true) !== sleeps ||
    !!current.passive !== passive
  ) {
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt,
        autoResume: resumes,
        snooze: sleeps,
        ...(passive && { passive: true as const }),
        ...(live && { live }),
        ...(recovery?.manual &&
          (choice || recovery.runId === thread.refusedContinuationOfRunId) && {
            manual: true as const,
          }),
      },
    };
  }
  if (
    !resumes ||
    waiting ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${current.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(current.requestId === undefined ? {} : { usageLimitRecoveryRequestId: current.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}
