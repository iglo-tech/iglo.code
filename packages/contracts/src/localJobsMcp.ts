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
  profile: Schema.optional(
    LocalJobProfile.annotate({
      description: "small 2 GB/1 CPU, medium 6 GB/2 (default), large 12 GB/4.",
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
    }),
  ),
  job: Schema.optional(OrchestratorMcpJobSummary),
  log: Schema.optional(Schema.String),
});
export type OrchestratorMcpJobResult = typeof OrchestratorMcpJobResult.Type;
