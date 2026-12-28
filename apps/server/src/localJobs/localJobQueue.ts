import type { LocalJob, LocalJobPriority, LocalJobProfile } from "@t3tools/contracts/localJobs";
import { LOCAL_JOB_PROFILES } from "@t3tools/contracts/localJobs";

const PRIORITY_RANK: Record<LocalJobPriority, number> = {
  interactive: 0,
  workflow: 1,
  scheduled: 2,
};

export interface QueuedEntry {
  readonly priority: LocalJobPriority;
  /** Submission order. */
  readonly seq: number;
  /** Set by Promote; a later promotion goes ahead of an earlier one. */
  readonly promotedSeq: number | null;
  readonly memoryBytes: number | null;
  readonly cpuPercent: number | null;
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
  readonly cpuBudgetPercent: number | null;
}

/**
 * Whether the head of the queue may start now. The head never gets skipped for a smaller job
 * behind it, so a large job is not starved; a job alone on the machine always fits.
 */
export function headMayStart(
  head: Pick<QueuedEntry, "memoryBytes" | "cpuPercent">,
  running: ReadonlyArray<Pick<QueuedEntry, "memoryBytes" | "cpuPercent">>,
  limits: AdmissionLimits,
): boolean {
  if (limits.paused || limits.guardTripped) return false;
  if (running.length >= limits.maxConcurrentJobs) return false;
  if (running.length === 0) return true;
  const fits = (budget: number | null, pick: (entry: typeof head) => number | null) =>
    budget === null ||
    running.reduce((sum, entry) => sum + (pick(entry) ?? 0), 0) + (pick(head) ?? 0) <= budget;
  return (
    fits(limits.memoryBudgetBytes, (entry) => entry.memoryBytes) &&
    fits(limits.cpuBudgetPercent, (entry) => entry.cpuPercent)
  );
}

const MiB = 1024 * 1024;

/** A profile's limits, capped to the machine's budget so a job larger than it can still run alone. */
export function profileLimits(
  profile: LocalJobProfile,
  budget: { readonly memoryBudgetBytes: number | null; readonly cpuBudgetPercent: number | null },
) {
  const { memoryMb, cpuPercent } = LOCAL_JOB_PROFILES[profile];
  return {
    memoryBytes:
      budget.memoryBudgetBytes === null ? null : Math.min(memoryMb * MiB, budget.memoryBudgetBytes),
    cpuPercent:
      budget.cpuBudgetPercent === null ? cpuPercent : Math.min(cpuPercent, budget.cpuBudgetPercent),
  };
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

const NEXT_PROFILE: Record<LocalJobProfile, LocalJobProfile | null> = {
  small: "medium",
  medium: "large",
  large: null,
};

/** One line on how a finished job ended. */
export function jobOutcomeLine(job: LocalJob): string {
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
      const limit =
        job.memoryLimitBytes === null
          ? ""
          : ` of ${Number((job.memoryLimitBytes / (1024 * MiB)).toFixed(1))} GB`;
      const next = NEXT_PROFILE[job.profile];
      return `${name} was killed${after}: it ran out of its \`${job.profile}\` memory limit${limit}. ${
        next === null
          ? "It already had the largest profile; run less at once (fewer test workers, one package) and retry."
          : `Retry with \`profile: "${next}"\`.`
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
export function jobReport(job: LocalJob, log: JobLog): string {
  const outcome = jobOutcomeLine(job);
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
