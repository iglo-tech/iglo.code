import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  LOCAL_JOB_LOG_MAX_TAIL_LINES,
  LocalJobEndReason,
  LocalJobId,
  LocalJobProfile,
  LocalJobStatus,
} from "./localJobs.ts";
import { clampedPositiveInt } from "./orchestratorMcp.ts";

const LOCAL_JOB_MAX_TIMEOUT_MINUTES = 360;
export const LOCAL_JOB_DEFAULT_TIMEOUT_MINUTES = 60;

export const OrchestratorMcpJobRunInput = Schema.Struct({
  command: TrimmedNonEmptyString.annotate({ description: "Shell command, run with `sh -c`." }),
  label: Schema.optional(Schema.String.annotate({ description: "Short name." })),
  cwd: Schema.optional(
    Schema.String.annotate({ description: "Absolute. Default: your worktree." }),
  ),
  memoryGb: Schema.optional(
    Schema.Number.check(Schema.isBetween({ minimum: 0.25, maximum: 512 })).annotate({
      description:
        "Rough RAM estimate in GB (0.25–512), not a limit (e.g. 0.5–1 lint/unit, 2–4 build/pkg tests, 8–16 full verify). Default 4.",
    }),
  ),
  cpuCores: Schema.optional(
    Schema.Number.check(Schema.isBetween({ minimum: 0.25, maximum: 128 })).annotate({
      description:
        "Expected CPU cores (0.25–128) for scheduling & CPU share; idle cores are not throttled. Default 2.",
    }),
  ),
  profile: Schema.optional(
    LocalJobProfile.annotate({
      description:
        "Legacy preset (small 2G/1c, medium 6G/2c, large 12G/4c). Prefer memoryGb + cpuCores.",
    }),
  ),
  timeoutMinutes: Schema.optional(
    clampedPositiveInt(LOCAL_JOB_MAX_TIMEOUT_MINUTES).annotate({
      description: "Default 60, max 360.",
    }),
  ),
  wait: Schema.optional(
    Schema.Boolean.annotate({
      description: "Wait up to 10 min for the result instead of a wake.",
    }),
  ),
});
export type OrchestratorMcpJobRunInput = typeof OrchestratorMcpJobRunInput.Type;

export const OrchestratorMcpJobSummary = Schema.Struct({
  jobId: LocalJobId,
  status: LocalJobStatus,
  command: Schema.String,
  queuePosition: Schema.NullOr(PositiveInt),
  endReason: Schema.NullOr(LocalJobEndReason),
  exitCode: Schema.NullOr(Schema.Int),
  durationSeconds: Schema.NullOr(NonNegativeInt),
});
export type OrchestratorMcpJobSummary = typeof OrchestratorMcpJobSummary.Type;

export const OrchestratorMcpJobRunResult = Schema.Struct({
  job: OrchestratorMcpJobSummary,
  /** The finished job's summary and output tail, or what happens next. */
  message: Schema.String,
});
export type OrchestratorMcpJobRunResult = typeof OrchestratorMcpJobRunResult.Type;

export const OrchestratorMcpJobInput = Schema.Struct({
  action: Schema.Literals(["list", "status", "log", "cancel"]).annotate({
    description: "`list` your jobs; `status`, `log`, `cancel` by `jobId`.",
  }),
  jobId: Schema.optional(LocalJobId),
  tailLines: Schema.optional(
    clampedPositiveInt(LOCAL_JOB_LOG_MAX_TAIL_LINES).annotate({
      description: "`log`: last lines (200).",
    }),
  ),
  match: Schema.optional(
    Schema.String.annotate({ description: "`log`: only lines containing this." }),
  ),
});
export type OrchestratorMcpJobInput = typeof OrchestratorMcpJobInput.Type;

export const OrchestratorMcpJobResult = Schema.Struct({
  jobs: Schema.optional(Schema.Array(OrchestratorMcpJobSummary)),
  queue: Schema.optional(
    Schema.Struct({
      running: NonNegativeInt,
      queued: NonNegativeInt,
      maxConcurrentJobs: PositiveInt,
      paused: Schema.Boolean,
      memoryBudgetGb: Schema.optional(Schema.NullOr(Schema.Number)),
      memoryReservedGb: Schema.optional(Schema.Number),
      cpuBudgetCores: Schema.optional(Schema.NullOr(Schema.Number)),
      cpuReservedCores: Schema.optional(Schema.Number),
      hostMemoryAvailableGb: Schema.optional(Schema.NullOr(Schema.Number)),
      hostCpuUtilizationPercent: Schema.optional(Schema.NullOr(Schema.Number)),
    }),
  ),
  job: Schema.optional(OrchestratorMcpJobSummary),
  log: Schema.optional(Schema.String),
});
export type OrchestratorMcpJobResult = typeof OrchestratorMcpJobResult.Type;
