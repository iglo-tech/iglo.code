import type {
  LocalJob,
  LocalJobPriority,
  LocalJobProfile,
  LocalJobSettings,
} from "@t3tools/contracts/localJobs";
import {
  DEFAULT_LOCAL_JOB_CPU_PERCENT,
  DEFAULT_LOCAL_JOB_MEMORY_BUDGET_RATIO,
  DEFAULT_LOCAL_JOB_MEMORY_MB,
  LOCAL_JOB_PROFILES,
  MAX_LOCAL_JOB_CONCURRENCY,
} from "@t3tools/contracts/localJobs";

const PRIORITY_RANK: Record<LocalJobPriority, number> = {
  interactive: 0,
  workflow: 1,
  scheduled: 2,
};

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

export const JOB_WARMUP_MS = 20_000;
const HOST_SAMPLE_FRESHNESS_MS = 5_000;
export const MAX_HOST_SAMPLE_AGE_MS = 30_000;
export const MAX_BACKFILL_SKIPS = 3;
const ELASTIC_MEMORY_OVERCOMMIT_FACTOR = 1.5;
const ELASTIC_CPU_OVERCOMMIT_FACTOR = 2;
const WARM_MEMORY_SPIKE_MARGIN = 0.25;
const ELASTIC_CPU_TARGET_PERCENT = 85;

export interface QueuedEntry {
  readonly priority: LocalJobPriority;
  /** Submission order. */
  readonly seq: number;
  /** Set by Promote; a later promotion goes ahead of an earlier one. */
  readonly promotedSeq: number | null;
  readonly memoryBytes: number | null;
  readonly cpuPercent: number | null;
}

export interface BackfillableEntry extends QueuedEntry {
  /** How many jobs behind this entry have already started ahead of it. */
  readonly backfillSkips: number;
}

export interface RunningEntry {
  readonly memoryBytes: number | null;
  readonly cpuPercent: number | null;
  /** Epoch ms when the job began running; undefined treats the job as still warming up. */
  readonly startedAtMs?: number | undefined;
}

export interface LiveHostResources {
  readonly totalMemoryBytes: number;
  readonly availableMemoryBytes: number | null;
  readonly cpuCores: number;
  readonly cpuUtilizationPercent: number | null;
  readonly sampledAtMs: number | null;
}

/** Promoted jobs first (latest promotion first), then by priority, then FIFO. */
export function compareQueued(left: QueuedEntry, right: QueuedEntry): number {
  if (left.promotedSeq !== null || right.promotedSeq !== null) {
    if (left.promotedSeq === null) return 1;
    if (right.promotedSeq === null) return -1;
    return right.promotedSeq - left.promotedSeq;
  }
  return PRIORITY_RANK[left.priority] - PRIORITY_RANK[right.priority] || left.seq - right.seq;
}

export interface AdmissionLimits {
  readonly paused: boolean;
  readonly guardTripped: boolean;
  readonly maxConcurrentJobs: number;
  readonly memoryBudgetBytes: number | null;
  readonly memoryBudgetExplicit?: boolean | undefined;
  readonly cpuBudgetPercent: number | null;
  readonly cpuBudgetExplicit?: boolean | undefined;
  readonly memoryGuardPercent?: number | null | undefined;
  readonly host?: LiveHostResources | undefined;
  readonly nowMs?: number | undefined;
}

export interface RequestedResources {
  readonly memoryMb: number;
  readonly cpuPercent: number;
  readonly profile: LocalJobProfile;
}

export function resolveRequestedResources(input: {
  readonly memoryGb?: number | undefined;
  readonly cpuCores?: number | undefined;
  readonly profile?: LocalJobProfile | undefined;
}): RequestedResources {
  const preset = input.profile !== undefined ? LOCAL_JOB_PROFILES[input.profile] : undefined;
  const memoryMb =
    input.memoryGb !== undefined
      ? Math.max(256, Math.round(input.memoryGb * 1024))
      : (preset?.memoryMb ?? DEFAULT_LOCAL_JOB_MEMORY_MB);
  const cpuPercent =
    input.cpuCores !== undefined
      ? Math.max(25, Math.round(input.cpuCores * 100))
      : (preset?.cpuPercent ?? DEFAULT_LOCAL_JOB_CPU_PERCENT);
  const profile: LocalJobProfile =
    input.profile !== undefined && input.memoryGb === undefined
      ? input.profile
      : memoryMb <= 2048
        ? "small"
        : memoryMb <= 6144
          ? "medium"
          : "large";
  return { memoryMb, cpuPercent, profile };
}

export interface EffectiveHostLimits {
  readonly maxConcurrentJobs: number;
  readonly memoryBudgetBytes: number;
  readonly memoryBudgetExplicit: boolean;
  readonly cpuBudgetPercent: number;
  readonly cpuBudgetExplicit: boolean;
}

/** Resolves null settings against the machine's actual RAM and logical CPU count. */
export function effectiveHostLimits(
  settings: LocalJobSettings,
  host: { readonly totalMemoryBytes: number; readonly cpuCores: number },
): EffectiveHostLimits {
  const cpus = Math.max(1, Math.floor(host.cpuCores));
  return {
    maxConcurrentJobs:
      settings.maxConcurrentJobs ?? Math.min(MAX_LOCAL_JOB_CONCURRENCY, Math.max(2, cpus)),
    memoryBudgetBytes:
      settings.memoryBudgetMb !== null
        ? settings.memoryBudgetMb * MiB
        : Math.max(
            512 * MiB,
            Math.floor(host.totalMemoryBytes * DEFAULT_LOCAL_JOB_MEMORY_BUDGET_RATIO),
          ),
    memoryBudgetExplicit: settings.memoryBudgetMb !== null,
    cpuBudgetPercent: settings.cpuBudgetPercent !== null ? settings.cpuBudgetPercent : cpus * 100,
    cpuBudgetExplicit: settings.cpuBudgetPercent !== null,
  };
}

/** Caps a job's request to the machine's budget so a single oversized job can still run alone. */
export function capJobResources(
  requested: { readonly memoryMb: number; readonly cpuPercent: number },
  budget: { readonly memoryBudgetBytes: number | null; readonly cpuBudgetPercent: number | null },
) {
  return {
    memoryBytes:
      budget.memoryBudgetBytes === null
        ? requested.memoryMb * MiB
        : Math.min(requested.memoryMb * MiB, budget.memoryBudgetBytes),
    cpuPercent:
      budget.cpuBudgetPercent === null
        ? requested.cpuPercent
        : Math.min(requested.cpuPercent, budget.cpuBudgetPercent),
  };
}

/** A legacy profile's limits, capped to the machine's budget so a job larger than it can still run alone. */
export function profileLimits(
  profile: LocalJobProfile,
  budget: { readonly memoryBudgetBytes: number | null; readonly cpuBudgetPercent: number | null },
) {
  return capJobResources(LOCAL_JOB_PROFILES[profile], budget);
}

const isWarmingUp = (entry: RunningEntry, limits: AdmissionLimits): boolean => {
  if (entry.startedAtMs === undefined || limits.nowMs === undefined) return true;
  if (limits.nowMs - entry.startedAtMs < JOB_WARMUP_MS) return true;
  const sampledAtMs = limits.host?.sampledAtMs ?? null;
  return sampledAtMs === null || sampledAtMs < entry.startedAtMs + HOST_SAMPLE_FRESHNESS_MS;
};

const hasFreshHostSample = (limits: AdmissionLimits): boolean => {
  const sampledAtMs = limits.host?.sampledAtMs ?? null;
  return (
    sampledAtMs !== null &&
    limits.nowMs !== undefined &&
    limits.nowMs - sampledAtMs <= MAX_HOST_SAMPLE_AGE_MS
  );
};

/**
 * Whether `candidate` may start alongside `running`. Uses static reservations up to the budget;
 * when a budget is automatic (not explicitly locked by the user) and running jobs have warmed up,
 * live host RAM and CPU headroom can admit more jobs so idle hardware does not sit unused.
 */
export function jobMayStart(
  candidate: Pick<QueuedEntry, "memoryBytes" | "cpuPercent">,
  running: ReadonlyArray<RunningEntry>,
  limits: AdmissionLimits,
): boolean {
  if (limits.paused || limits.guardTripped) return false;
  if (running.length >= limits.maxConcurrentJobs) return false;
  if (running.length === 0) return true;

  const memoryFits = (): boolean => {
    if (limits.memoryBudgetBytes === null) return true;
    const reserved = running.reduce((sum, entry) => sum + (entry.memoryBytes ?? 0), 0);
    const needed = candidate.memoryBytes ?? 0;
    if (reserved + needed <= limits.memoryBudgetBytes) return true;
    if (limits.memoryBudgetExplicit === true || !hasFreshHostSample(limits)) return false;
    const host = limits.host;
    if (host === undefined || host.availableMemoryBytes === null || host.totalMemoryBytes <= 0) {
      return false;
    }
    if (
      reserved + needed >
      Math.floor(limits.memoryBudgetBytes * ELASTIC_MEMORY_OVERCOMMIT_FACTOR)
    ) {
      return false;
    }
    let pendingWarmup = 0;
    let warmSpikeMargin = 0;
    for (const entry of running) {
      const memory = entry.memoryBytes ?? 0;
      if (isWarmingUp(entry, limits)) pendingWarmup += memory;
      else warmSpikeMargin += memory * WARM_MEMORY_SPIKE_MARGIN;
    }
    const guardHeadroom =
      limits.memoryGuardPercent === null || limits.memoryGuardPercent === undefined
        ? host.totalMemoryBytes * 0.1
        : host.totalMemoryBytes * (1 - limits.memoryGuardPercent / 100);
    const safetyFloor = guardHeadroom + Math.min(2 * GiB, Math.floor(host.totalMemoryBytes * 0.05));
    return host.availableMemoryBytes - pendingWarmup - warmSpikeMargin - needed >= safetyFloor;
  };

  const cpuFits = (): boolean => {
    if (limits.cpuBudgetPercent === null) return true;
    const reserved = running.reduce((sum, entry) => sum + (entry.cpuPercent ?? 0), 0);
    const needed = candidate.cpuPercent ?? 0;
    if (reserved + needed <= limits.cpuBudgetPercent) return true;
    if (limits.cpuBudgetExplicit === true || !hasFreshHostSample(limits)) return false;
    const host = limits.host;
    if (host === undefined || host.cpuUtilizationPercent === null || host.cpuCores <= 0) {
      return false;
    }
    if (reserved + needed > limits.cpuBudgetPercent * ELASTIC_CPU_OVERCOMMIT_FACTOR) {
      return false;
    }
    const pendingWarmup = running.reduce(
      (sum, entry) => sum + (isWarmingUp(entry, limits) ? (entry.cpuPercent ?? 0) : 0),
      0,
    );
    const liveBusyCpu = (host.cpuUtilizationPercent / 100) * host.cpuCores * 100;
    const targetCeiling = host.cpuCores * ELASTIC_CPU_TARGET_PERCENT;
    return liveBusyCpu + pendingWarmup + needed <= targetCeiling;
  };

  return memoryFits() && cpuFits();
}

/**
 * Picks jobs from a sorted queue to start now. Smaller jobs of equal priority may backfill past a
 * waiting larger job up to `MAX_BACKFILL_SKIPS` times so idle capacity is used without starving
 * large or promoted jobs.
 */
export function selectJobsToStart<T extends BackfillableEntry>(
  queue: ReadonlyArray<T>,
  running: ReadonlyArray<RunningEntry>,
  limits: AdmissionLimits,
): {
  readonly start: ReadonlyArray<T>;
  readonly skipped: ReadonlyMap<T, number>;
} {
  const start: Array<T> = [];
  const skipped = new Map<T, number>();
  if (limits.paused || limits.guardTripped) return { start, skipped };

  const active: Array<RunningEntry> = [...running];
  const waiters: Array<T> = [];
  const totalSkips = (entry: T) => entry.backfillSkips + (skipped.get(entry) ?? 0);

  for (const candidate of queue) {
    if (active.length >= limits.maxConcurrentJobs) break;
    let blockedByWaiter = false;
    for (const waiter of waiters) {
      if (
        waiter.promotedSeq !== null ||
        totalSkips(waiter) >= MAX_BACKFILL_SKIPS ||
        PRIORITY_RANK[candidate.priority] > PRIORITY_RANK[waiter.priority]
      ) {
        blockedByWaiter = true;
        break;
      }
    }
    if (blockedByWaiter) break;

    if (jobMayStart(candidate, active, limits)) {
      start.push(candidate);
      active.push({
        memoryBytes: candidate.memoryBytes,
        cpuPercent: candidate.cpuPercent,
        startedAtMs: limits.nowMs,
      });
      for (const waiter of waiters) {
        skipped.set(waiter, (skipped.get(waiter) ?? 0) + 1);
      }
    } else {
      waiters.push(candidate);
      if (candidate.promotedSeq !== null || totalSkips(candidate) >= MAX_BACKFILL_SKIPS) {
        break;
      }
    }
  }

  return { start, skipped };
}

/** The tail of a job's combined output, bounded in memory. */
export class JobLog {
  #chunks: Array<string> = [];
  #keptBytes = 0;
  #totalBytes = 0;
  #truncated = false;
  /** Whether the kept text starts partway through a line. */
  #partialHead = false;

  readonly limitBytes: number;

  constructor(limitBytes: number) {
    this.limitBytes = limitBytes;
  }

  append(text: string): void {
    if (text.length === 0) return;
    const bytes = Buffer.byteLength(text);
    this.#chunks.push(text);
    this.#keptBytes += bytes;
    this.#totalBytes += bytes;
    while (this.#keptBytes > this.limitBytes && this.#chunks.length > 1) {
      const dropped = this.#chunks.shift()!;
      this.#keptBytes -= Buffer.byteLength(dropped);
      this.#truncated = true;
      this.#partialHead = !dropped.endsWith("\n");
    }
    if (this.#keptBytes > this.limitBytes) {
      // Cut by bytes; a character split at the cut sits in the partial first line `tail` drops.
      const kept = Buffer.from(this.#chunks[0]!).subarray(-this.limitBytes).toString();
      this.#chunks = [kept];
      this.#keptBytes = Buffer.byteLength(kept);
      this.#truncated = true;
      this.#partialHead = true;
    }
  }

  get totalBytes(): number {
    return this.#totalBytes;
  }

  get truncated(): boolean {
    return this.#truncated;
  }

  /** The last `lines` lines, after keeping only those containing `match`. */
  tail(lines: number, match?: string): string {
    let all = this.#chunks.join("").split("\n");
    // A partly dropped first line is noise.
    if (this.#partialHead) all = all.slice(1);
    if (all.at(-1) === "") all = all.slice(0, -1);
    if (match !== undefined && match.length > 0) {
      all = all.filter((line) => line.includes(match));
    }
    return all.slice(-lines).join("\n");
  }
}

const ERROR_LINE = /error|fail|panic|exception|✗|×|✘|FAIL|ERR!/i;
const SUMMARY_TAIL_LINES = 40;
const SUMMARY_ERROR_LINES = 20;
const SUMMARY_MAX_CHARS = 3_000;

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

export function durationSeconds(job: Pick<LocalJob, "startedAt" | "endedAt">): number | null {
  if (job.startedAt === null || job.endedAt === null) return null;
  return Math.max(0, Math.round((Date.parse(job.endedAt) - Date.parse(job.startedAt)) / 1000));
}

const clip = (text: string) =>
  text.length <= SUMMARY_MAX_CHARS ? text : `…${text.slice(text.length - SUMMARY_MAX_CHARS)}`;

const formatGb = (gb: number) => Number(gb.toFixed(1));

export function nextMemoryGbSuggestion(
  currentBytes: number,
  memoryBudgetBytes: number | null,
): number | null {
  if (memoryBudgetBytes !== null && currentBytes >= memoryBudgetBytes) return null;
  const currentGb = currentBytes / GiB;
  const doubled = currentGb < 1 ? 1 : currentGb < 2 ? 2 : Math.ceil(currentGb * 2);
  const capped =
    memoryBudgetBytes === null
      ? doubled
      : Math.min(doubled, Math.floor((memoryBudgetBytes / GiB) * 10) / 10);
  return capped > currentGb ? formatGb(capped) : null;
}

/** One line on how a finished job ended. */
export function jobOutcomeLine(job: LocalJob, memoryBudgetBytes: number | null = null): string {
  const name = `Job ${job.id} (\`${job.label ?? job.command}\`)`;
  const took = durationSeconds(job);
  const after = took === null ? "" : ` after ${formatDuration(took)}`;
  switch (job.status) {
    case "succeeded":
      return `${name} passed${after}.`;
    case "cancelled":
      return `${name} was cancelled${after}.`;
    default:
      break;
  }
  switch (job.endReason) {
    case "oom": {
      if (job.memoryLimitBytes === null) {
        return `${name} was killed${after}: it ran out of memory. Retry with a higher \`memoryGb\`.`;
      }
      const currentGb = formatGb(job.memoryLimitBytes / GiB);
      const nextGb = nextMemoryGbSuggestion(job.memoryLimitBytes, memoryBudgetBytes);
      return `${name} was killed${after}: it ran out of its ${currentGb} GB memory limit. ${
        nextGb === null
          ? "It already had this machine's full memory budget; run less at once (fewer test workers, one package) and retry."
          : `Retry with \`memoryGb: ${nextGb}\`.`
      }`;
    }
    case "timeout":
      return `${name} timed out${after} (limit ${job.timeoutMinutes} min). Raise \`timeoutMinutes\` or run less at once.`;
    case "spawn":
      return `${name} could not start. Check the command and \`cwd\`.`;
    case "shutdown":
      return `${name} was stopped because the iglo.code server shut down. Run it again.`;
    case "signal":
      return `${name} was killed by ${job.signal ?? "a signal"}${after}.`;
    default:
      return `${name} failed with exit code ${job.exitCode ?? "unknown"}${after}.`;
  }
}

/** The text that wakes the thread: outcome, the error lines, and the output tail. */
export function jobReport(
  job: LocalJob,
  log: JobLog,
  memoryBudgetBytes: number | null = null,
): string {
  const outcome = jobOutcomeLine(job, memoryBudgetBytes);
  if (job.status === "succeeded" || job.status === "cancelled") {
    const tail = log.tail(5);
    return tail.length === 0 ? outcome : `${outcome}\nLast output:\n\`\`\`\n${clip(tail)}\n\`\`\``;
  }
  const tail = log.tail(SUMMARY_TAIL_LINES);
  const tailLines = new Set(tail.split("\n"));
  const errors = log
    .tail(Number.MAX_SAFE_INTEGER)
    .split("\n")
    .filter((line) => ERROR_LINE.test(line) && !tailLines.has(line))
    .slice(-SUMMARY_ERROR_LINES)
    .join("\n");
  return [
    outcome,
    ...(errors.length === 0 ? [] : [`Error lines:\n\`\`\`\n${clip(errors)}\n\`\`\``]),
    ...(tail.length === 0 ? [] : [`Last output:\n\`\`\`\n${clip(tail)}\n\`\`\``]),
    `Full log: \`job\` action \`log\`, jobId \`${job.id}\`.`,
  ].join("\n");
}
