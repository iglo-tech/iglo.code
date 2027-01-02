import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

// Fork: heavy commands agents hand to this machine's queue, so a few run at once instead of all.

export const LocalJobId = TrimmedNonEmptyString.pipe(Schema.brand("LocalJobId"));
export type LocalJobId = typeof LocalJobId.Type;

/** Highest first; FIFO within one. */
export const LocalJobPriority = Schema.Literals(["interactive", "workflow", "scheduled"]);
export type LocalJobPriority = typeof LocalJobPriority.Type;

export const LocalJobProfile = Schema.Literals(["small", "medium", "large"]);
export type LocalJobProfile = typeof LocalJobProfile.Type;

/** Legacy preset sizes; agents prefer granular `memoryGb` and `cpuCores`. */
export const LOCAL_JOB_PROFILES: Readonly<
  Record<LocalJobProfile, { readonly memoryMb: number; readonly cpuPercent: number }>
> = {
  small: { memoryMb: 2048, cpuPercent: 100 },
  medium: { memoryMb: 6144, cpuPercent: 200 },
  large: { memoryMb: 12288, cpuPercent: 400 },
};

export const DEFAULT_LOCAL_JOB_MEMORY_MB = 4096;
export const DEFAULT_LOCAL_JOB_CPU_PERCENT = 200;
export const DEFAULT_LOCAL_JOB_MEMORY_BUDGET_RATIO = 0.75;

/** `cgroup`: systemd user scopes measure memory and set CPU weights. `count`: advisory scheduling only. */
export const LocalJobEnforcement = Schema.Literals(["cgroup", "count"]);
export type LocalJobEnforcement = typeof LocalJobEnforcement.Type;

export const LocalJobStatus = Schema.Literals([
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);
export type LocalJobStatus = typeof LocalJobStatus.Type;

/** Why a job that did not succeed ended. */
export const LocalJobEndReason = Schema.Literals([
  "exit",
  "signal",
  "oom",
  "timeout",
  "cancelled",
  "spawn",
  "shutdown",
]);
export type LocalJobEndReason = typeof LocalJobEndReason.Type;

export const LocalJob = Schema.Struct({
  id: LocalJobId,
  command: Schema.String,
  label: Schema.NullOr(Schema.String),
  cwd: Schema.String,
  priority: LocalJobPriority,
  profile: LocalJobProfile,
  status: LocalJobStatus,
  endReason: Schema.NullOr(LocalJobEndReason),
  threadId: Schema.NullOr(ThreadId),
  projectId: Schema.NullOr(ProjectId),
  /** 1 is next; null unless queued. */
  queuePosition: Schema.NullOr(PositiveInt),
  promoted: Schema.Boolean,
  /** Rough memory estimate the queue schedules by, never a limit; null from older count-only peers. */
  memoryLimitBytes: Schema.NullOr(NonNegativeInt),
  /** Highest sampled memory and swap use without page cache; absent when unmeasured (macOS, older peers). */
  memoryPeakBytes: Schema.optional(NonNegativeInt),
  /** Effective CPU share in percent (100 = 1 core); null from older count-only peers. */
  cpuLimitPercent: Schema.NullOr(NonNegativeInt),
  timeoutMinutes: PositiveInt,
  exitCode: Schema.NullOr(Schema.Int),
  signal: Schema.NullOr(Schema.String),
  logBytes: NonNegativeInt,
  createdAt: Schema.String,
  startedAt: Schema.NullOr(Schema.String),
  endedAt: Schema.NullOr(Schema.String),
});
export type LocalJob = typeof LocalJob.Type;

export const LocalJobQueueSnapshot = Schema.Struct({
  enforcement: LocalJobEnforcement,
  paused: Schema.Boolean,
  maxConcurrentJobs: PositiveInt,
  /** Null only from older count-only peers. */
  memoryBudgetBytes: Schema.NullOr(NonNegativeInt),
  memoryReservedBytes: NonNegativeInt,
  cpuBudgetPercent: Schema.NullOr(NonNegativeInt),
  cpuReservedPercent: NonNegativeInt,
  /** Set while host memory use is above the guard, which holds the queue. */
  memoryGuard: Schema.Struct({
    limitPercent: Schema.NullOr(NonNegativeInt),
    usedPercent: Schema.NullOr(Schema.Number),
    tripped: Schema.Boolean,
  }),
  running: Schema.Array(LocalJob),
  queued: Schema.Array(LocalJob),
  /** Newest first. */
  recent: Schema.Array(LocalJob),
});
export type LocalJobQueueSnapshot = typeof LocalJobQueueSnapshot.Type;

export const LOCAL_JOB_LOG_MAX_TAIL_LINES = 2000;
const LogTailLines = PositiveInt.check(Schema.isLessThanOrEqualTo(LOCAL_JOB_LOG_MAX_TAIL_LINES));

export const LocalJobLog = Schema.Struct({
  jobId: LocalJobId,
  status: LocalJobStatus,
  text: Schema.String,
  /** Every byte the job wrote; older output past the kept tail is gone. */
  totalBytes: NonNegativeInt,
  truncated: Schema.Boolean,
});
export type LocalJobLog = typeof LocalJobLog.Type;

export const LocalJobIdInput = Schema.Struct({ jobId: LocalJobId });
export type LocalJobIdInput = typeof LocalJobIdInput.Type;

export const LocalJobLogInput = Schema.Struct({
  jobId: LocalJobId,
  tailLines: Schema.optional(LogTailLines),
});
export type LocalJobLogInput = typeof LocalJobLogInput.Type;

export const PeerLinkLocalJobsInput = Schema.Struct({ environmentId: EnvironmentId });
export type PeerLinkLocalJobsInput = typeof PeerLinkLocalJobsInput.Type;

export const PeerLinkLocalJobLogInput = Schema.Struct({
  environmentId: EnvironmentId,
  jobId: LocalJobId,
  tailLines: Schema.optional(LogTailLines),
});
export type PeerLinkLocalJobLogInput = typeof PeerLinkLocalJobLogInput.Type;

export class LocalJobError extends Schema.TaggedError<LocalJobError>()("LocalJobError", {
  reason: Schema.Literals(["not_found", "not_cancellable", "not_queued"]),
  jobId: LocalJobId,
}) {
  override get message(): string {
    switch (this.reason) {
      case "not_found":
        return `Job ${this.jobId} was not found. Finished jobs are kept only for a while.`;
      case "not_cancellable":
        return `Job ${this.jobId} has already finished.`;
      case "not_queued":
        return `Job ${this.jobId} is not waiting in the queue.`;
    }
  }
}

export const MAX_LOCAL_JOB_CONCURRENCY = 32;
const DEFAULT_LOCAL_JOB_MEMORY_GUARD_PERCENT = 90;

const MaxConcurrentJobs = Schema.NullOr(
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_LOCAL_JOB_CONCURRENCY })),
);
const MemoryBudgetMb = Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(512)));
const CpuBudgetPercent = Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(50)));
const MemoryGuardPercent = Schema.NullOr(
  Schema.Int.check(Schema.isBetween({ minimum: 50, maximum: 99 })),
);

/** This machine's queue limits. Null values follow the machine: CPU-scaled slots, 75% RAM, 100% CPUs. */
export const LocalJobSettings = Schema.Struct({
  maxConcurrentJobs: MaxConcurrentJobs.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  memoryBudgetMb: MemoryBudgetMb.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  cpuBudgetPercent: CpuBudgetPercent.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** New jobs wait while host memory use is above this percent; null is off. */
  memoryGuardPercent: MemoryGuardPercent.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_LOCAL_JOB_MEMORY_GUARD_PERCENT)),
  ),
  /** Drain: running jobs finish, queued ones wait. */
  paused: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});
export type LocalJobSettings = typeof LocalJobSettings.Type;

// No decoding defaults here: an absent key must leave the saved value alone.
export const LocalJobSettingsPatch = Schema.Struct({
  maxConcurrentJobs: Schema.optionalKey(MaxConcurrentJobs),
  memoryBudgetMb: Schema.optionalKey(MemoryBudgetMb),
  cpuBudgetPercent: Schema.optionalKey(CpuBudgetPercent),
  memoryGuardPercent: Schema.optionalKey(MemoryGuardPercent),
  paused: Schema.optionalKey(Schema.Boolean),
});
