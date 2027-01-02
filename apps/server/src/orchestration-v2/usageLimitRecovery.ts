import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import {
  isCompactionCommandMessage,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2LimitRecovery,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import {
  type UsageReport,
  usageProbeTime,
  usageReports,
} from "@t3tools/provider-core/server/usageLimits";
import {
  applicableUsageWindows,
  exhaustedUsageWindow,
  hubRoutes,
  instanceHubs,
} from "@t3tools/shared/usageLimits";
import { hubPoolDeadline } from "../usage/UsageLimitSources.ts";
import {
  isRefusedContinuationRetry,
  REFUSED_CONTINUATION_BACKOFF_MINUTES,
  refusedContinuationRetryAt,
  USAGE_LIMIT_MAX_OVERDUE_ARM_MS,
} from "@t3tools/shared/orchestrationV2ThreadError";
import {
  explicitlyRequested,
  LIMIT_RECOVERY_ARM_ID_PREFIX,
  LIMIT_RECOVERY_RESUME_ID_PREFIX,
} from "./LimitRecoveryRequest.ts";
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

/** Whether a step of a launched workflow thread, not a person's later turn, ended in `runId`. */
export function workflowOwnsRun(
  thread: Pick<OrchestrationV2AppThread, "lineage" | "workflowRun">,
  runs: ReadonlyArray<OrchestrationV2Run>,
  runId: OrchestrationV2Run["id"],
): boolean {
  if (!thread.lineage.workflowStep && thread.workflowRun === undefined) return false;
  const seen = new Set<string>();
  let id: OrchestrationV2Run["id"] | undefined = runId;
  while (id !== undefined && !seen.has(id)) {
    seen.add(id);
    const current: string = id;
    const run = runs.find((candidate) => candidate.id === current);
    if (run === undefined || workflowMessage(run, true)) return true;
    if (run.manualLimitResume || run.manualContinuationOfRunId !== undefined) return false;
    id = continuationSource(run);
  }
  return false;
}

const LIMIT_COMPACTION_ID_PREFIX = "limit-compact:";
export const limitCompactionMessageId = (
  threadId: OrchestrationV2AppThread["id"],
  failedRunId: OrchestrationV2Run["id"],
) => MessageId.make(`${LIMIT_COMPACTION_ID_PREFIX}${threadId}:${failedRunId}`);

/** The `/compact` that repeats one its provider's usage limit refused, on the compaction model. */
export const isLimitCompaction = (
  message: Pick<
    OrchestrationV2ConversationMessage,
    "id" | "role" | "text" | "attachments" | "createdBy" | "creationSource"
  >,
): boolean =>
  message.id.startsWith(LIMIT_COMPACTION_ID_PREFIX) &&
  message.createdBy === "agent" &&
  message.creationSource === "server" &&
  isCompactionCommandMessage(message);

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

// A streamed partial reading covers some windows only, so the last full probe stays authoritative.
const fullReport = (provider: ServerProvider) =>
  usageReports(provider).findLast((report) => !report.partial);

export const failedAt = (thread: Candidate) =>
  thread.latestRunCompletedAt ?? thread.latestRunRequestedAt ?? thread.updatedAt;

export interface RefusalProbeWindowSnapshot {
  readonly usedPercent: number;
  readonly resetsAtMs: number | null;
}

export interface RefusalProbeBaseline {
  readonly checkedAtMs: number;
  readonly windows: ReadonlyMap<string, RefusalProbeWindowSnapshot>;
}

const REFILL_DROP_PERCENT = 5;
// Hubs derive a reset from their response time, so an unchanged one moves slightly between probes.
const RESET_JITTER_MS = 60_000;

function freshApplicableReadings(
  provider: ServerProvider,
  sources: readonly UsageLimitSourceSnapshot[],
  model: string,
  stopped: number,
) {
  const hubs = instanceHubs(provider, sources);
  if (hubs.length) {
    const routes = hubRoutes(hubs, provider.driver, model);
    const windows: Array<{
      readonly key: string;
      readonly checkedAtMs: number;
      readonly window: ServerProvider["models"] extends unknown
        ? NonNullable<ServerProvider["usageLimits"]>["windows"][number]
        : never;
    }> = [];
    for (const source of hubs) {
      if (source.error && source.accounts.length === 0) continue;
      for (const account of source.accounts.filter(routes)) {
        const limits = account.usageLimits;
        const checkedMs = Date.parse(limits.checkedAt);
        if (
          !(checkedMs > stopped) ||
          limits.stale ||
          limits.unavailable ||
          limits.windows.length === 0
        )
          continue;
        const applicable = applicableUsageWindows(
          { driver: account.driver, models: provider.models, usageLimits: limits },
          model,
        );
        for (const window of applicable) {
          windows.push({
            key: `${source.id}:${account.id}:${window.id}`,
            checkedAtMs: checkedMs,
            window,
          });
        }
      }
    }
    return windows;
  }
  const report = fullReport(provider);
  const limits = report?.usageLimits;
  const checkedMs = Date.parse(limits?.checkedAt ?? "");
  if (
    !report ||
    !limits?.windows.length ||
    !(checkedMs > stopped) ||
    limits.stale ||
    limits.unavailable ||
    provider.usageLimits?.stale ||
    provider.usageLimits?.unavailable
  )
    return [];
  return applicableUsageWindows(report, model).map((window) => ({
    key: window.id,
    checkedAtMs: checkedMs,
    window,
  }));
}

export function snapshotRefusalProbe(
  provider: ServerProvider | undefined,
  sources: readonly UsageLimitSourceSnapshot[],
  model: string,
  _stopped = 0,
): RefusalProbeBaseline | undefined {
  if (!provider) return undefined;
  // Capture the latest non-stale reading (including pre-failure) so a refill is still detected
  // even if the first fresh post-failure probe arrives after the quota has already reset.
  const entries = freshApplicableReadings(provider, sources, model, 0);
  if (entries.length === 0) return undefined;
  let checkedAtMs = 0;
  const windows = new Map<string, RefusalProbeWindowSnapshot>();
  for (const { key, checkedAtMs: checked, window } of entries) {
    if (checked > checkedAtMs) checkedAtMs = checked;
    const resetsAtMs = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    windows.set(key, {
      usedPercent: window.usedPercent ?? 0,
      resetsAtMs: Number.isFinite(resetsAtMs) ? resetsAtMs : null,
    });
  }
  return { checkedAtMs, windows };
}

export function soonestApplicableWindowReset(
  provider: ServerProvider | undefined,
  sources: readonly UsageLimitSourceSnapshot[],
  model: string,
  nowMs: number,
  stopped = 0,
): number | undefined {
  if (!provider) return undefined;
  let soonest = Infinity;
  for (const { window } of freshApplicableReadings(provider, sources, model, 0)) {
    const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    if (Number.isFinite(resetMs) && resetMs > nowMs) {
      soonest = Math.min(soonest, resetMs);
    } else if (
      !Number.isFinite(resetMs) &&
      (window.usedPercent ?? 0) === 0 &&
      stopped > 0 &&
      window.windowDurationMins !== undefined &&
      window.windowDurationMins > 0
    ) {
      const fullRolloverMs = stopped + window.windowDurationMins * 60_000;
      if (fullRolloverMs > nowMs) soonest = Math.min(soonest, fullRolloverMs);
    }
  }
  return Number.isFinite(soonest) ? soonest : undefined;
}

function quotaRefreshedSinceRefusal(
  provider: ServerProvider,
  sources: readonly UsageLimitSourceSnapshot[],
  model: string,
  stopped: number,
  nowMs: number,
  baseline: RefusalProbeBaseline | undefined,
): boolean {
  const entries = freshApplicableReadings(provider, sources, model, stopped);
  for (const { key, checkedAtMs, window } of entries) {
    const resetsAtMs = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    const hasReset = Number.isFinite(resetsAtMs);
    const durationMs = (window.windowDurationMins ?? 0) * 60_000;
    // An untouched bucket reports 0% used with no resetsAt (Antigravity epoch reset_time) or
    // one that slides with every probe, so its reset says nothing about a refill.
    const idle =
      (window.usedPercent ?? 0) === 0 &&
      (!hasReset || (durationMs > 0 && resetsAtMs - durationMs >= checkedAtMs - RESET_JITTER_MS));
    if (durationMs > 0) {
      if (
        idle ? nowMs - stopped >= durationMs : resetsAtMs - durationMs > stopped + RESET_JITTER_MS
      )
        return true;
    }
    if (!baseline || !(checkedAtMs > baseline.checkedAtMs)) continue;
    const previous = baseline.windows.get(key);
    if (!previous) continue;
    const used = window.usedPercent ?? 0;
    if (
      previous.usedPercent - used >= REFILL_DROP_PERCENT ||
      (previous.usedPercent > 0 && used === 0)
    )
      return true;
    if (previous.resetsAtMs !== null) {
      if (!idle && hasReset && resetsAtMs > previous.resetsAtMs + RESET_JITTER_MS) return true;
      if (nowMs >= previous.resetsAtMs && checkedAtMs > previous.resetsAtMs) return true;
    }
  }
  return false;
}

/**
 * Holds a counted refusal until its backoff and any reset it named pass. After the last step it
 * waits for a refill, or gives up when no reading can ever report one.
 */
function refusalBackoff(thread: Candidate, refusals: number, canProbe: boolean): Candidate {
  const retry = refusedContinuationRetryAt(failedAt(thread), refusals);
  if (!retry)
    return { ...thread, usageLimitResetAt: null, ...(canProbe && { live: "waiting" as const }) };
  const named = Date.parse(thread.usageLimitResetAt ?? "");
  return {
    ...thread,
    live: "retry",
    usageLimitResetAt: named > Date.parse(retry) ? thread.usageLimitResetAt : retry,
  };
}

export function resolveLimit(
  thread: Candidate & { readonly latestRunModel: string },
  provider: ServerProvider | undefined,
  sources: readonly UsageLimitSourceSnapshot[],
  nowMs: number,
  switchedAt = 0,
  refusalBaseline?: RefusalProbeBaseline,
): Candidate {
  const failure = failedAt(thread);
  const stopped = DateTime.toEpochMillis(failure);
  const previous = thread.limitRecovery?.runId === thread.latestRunId ? thread.limitRecovery : null;
  const fallback = Date.parse(thread.usageLimitResetAt ?? "");
  // Never resurrect long-abandoned work on the first successful probe after an upgrade.
  if (!previous && nowMs - (fallback > stopped ? fallback : stopped) > MAX_OVERDUE_ARM_MS)
    return thread;
  if (
    thread.failedProvider &&
    thread.failedProvider !== (provider?.instanceId ?? thread.providerInstanceId)
  )
    return thread;
  const hubs = provider ? instanceHubs(provider, sources) : [];
  const canProbe =
    hubs.length > 0 ||
    (provider?.usageLimits !== undefined &&
      provider.usageLimits.unavailable?.reason !== "unsupported" &&
      !provider.usageLimits.needsUsageAccess &&
      (!provider.usageLimits.externalUsage || provider.usageLimits.windows.length > 0));
  // Only a newer full reading or a login switch may replace what one confirmed for this run.
  const unconfirmed: Candidate =
    previous?.live === "blocked" || previous?.live === "cleared"
      ? { ...thread, live: previous.live, usageLimitResetAt: previous.resetAt }
      : previous?.live === "waiting" && (!(fallback > stopped) || thread.refusals)
        ? { ...thread, live: "waiting", usageLimitResetAt: null }
        : thread.refusals
          ? refusalBackoff(thread, thread.refusals, canProbe)
          : thread;
  if (!provider) return unconfirmed;
  const model = thread.latestRunModel;
  const switched = switchedAt > stopped;
  const report = fullReport(provider);
  const limits = report?.usageLimits;
  let deadline: number | undefined;
  if (switched) deadline = 0;
  else if (hubs.length) deadline = hubPoolDeadline(hubs, provider.driver, model, nowMs, stopped);
  else if (
    report &&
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
  if (deadline === undefined && previous?.live === "waiting" && !canProbe)
    return thread.refusals ? refusalBackoff(thread, thread.refusals, canProbe) : thread;
  if (deadline === undefined && (unconfirmed !== thread || fallback > stopped || !canProbe))
    return unconfirmed;
  const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
  if (deadline === 0) {
    const cleared: Candidate = {
      ...thread,
      live: "cleared",
      usageLimitResetAt:
        previous?.live === "cleared" ? previous.resetAt : at(Math.max(stopped + 1, nowMs)),
    };
    // A complete, unchanged 'available' reading cannot overrule repeated API refusals;
    // a rolled-over or refilled quota window since the refusal can.
    if (
      thread.continuation &&
      !switched &&
      previous?.live !== "blocked" &&
      previous?.live !== "cleared" &&
      !quotaRefreshedSinceRefusal(provider, sources, model, stopped, nowMs, refusalBaseline)
    ) {
      // The refusal named a reset beyond the backoff: hold until then, and let it clear after.
      if (!thread.refusals) return fallback > nowMs ? thread : cleared;
      return refusalBackoff(thread, thread.refusals, canProbe);
    }
    return cleared;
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

const resumeIdentity = (threadId: string, runId: string) => `${threadId}:${runId}:`;

/** Whether the user chose the resume `recovery` holds. */
export function explicitLimitResume(
  recovery: OrchestrationV2LimitRecovery,
  runs: ReadonlyArray<OrchestrationV2Run>,
): boolean {
  if (recovery.explicitResume !== undefined) return recovery.explicitResume;
  // Older servers re-armed a refused resume under their own ID, whoever asked for it. The message
  // that started the refused run still names the request before it.
  let { runId, resetAt, requestId } = recovery;
  for (let refusals = 0; refusals <= REFUSED_CONTINUATION_BACKOFF_MINUTES.length; refusals++) {
    if (explicitlyRequested({ requestId })) return true;
    const run = runs.find((candidate) => candidate.id === runId);
    const sourceRunId = run?.usageLimitContinuationOfRunId;
    if (!run || !sourceRunId || !isRefusedContinuationRetry(run, resetAt)) return false;
    const prefix = LIMIT_RECOVERY_RESUME_ID_PREFIX + resumeIdentity(run.threadId, sourceRunId);
    const request = run.userMessageId.startsWith(prefix)
      ? /^(\d+):(.+)$/.exec(run.userMessageId.slice(prefix.length))
      : null;
    if (!request) return false;
    runId = sourceRunId;
    resetAt = DateTime.formatIso(DateTime.makeUnsafe(Number(request[1])));
    requestId = CommandId.make(request[2]!);
  }
  return false;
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
  const identity = `${resumeIdentity(thread.id, thread.latestRunId)}${resetMs}`;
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
      commandId: CommandId.make(`${LIMIT_RECOVERY_ARM_ID_PREFIX}${identity}`),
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
    commandId: CommandId.make(`${LIMIT_RECOVERY_RESUME_ID_PREFIX}${deliveryIdentity}`),
    messageId: MessageId.make(`${LIMIT_RECOVERY_RESUME_ID_PREFIX}${deliveryIdentity}`),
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
