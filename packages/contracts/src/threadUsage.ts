// Fork: per-thread token and context usage, read from the orchestration projections.
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
} from "./baseSchemas.ts";
import { OrchestrationV2RunStatus } from "./orchestrationV2.ts";
import { clampedPositiveInt, OrchestratorMcpEnvironmentTarget } from "./orchestratorMcp.ts";

export const THREAD_USAGE_DEFAULT_TURN_LIMIT = 20;
export const THREAD_USAGE_DEFAULT_THREAD_LIMIT = 20;
const THREAD_USAGE_MAX_LIMIT = 100;

export const ThreadUsageSort = Schema.Literals([
  "recent",
  "contextTokens",
  "totalTokens",
  "growthRatio",
]);
export type ThreadUsageSort = typeof ThreadUsageSort.Type;

export const ThreadUsageTotals = Schema.Struct({
  /** Runs that reached the provider; one that failed before its turn started is not a turn. */
  turns: NonNegativeInt,
  /** Turns whose provider reported token counts; the sums cover only these. */
  turnsWithTokens: NonNegativeInt,
  /** Includes cache reads and writes. */
  inputTokens: Schema.NullOr(NonNegativeInt),
  cachedInputTokens: Schema.NullOr(NonNegativeInt),
  outputTokens: Schema.NullOr(NonNegativeInt),
});
export type ThreadUsageTotals = typeof ThreadUsageTotals.Type;

export const ThreadUsageContext = Schema.Struct({
  usedTokens: NonNegativeInt,
  maxTokens: Schema.NullOr(PositiveInt),
  usedPercent: Schema.NullOr(Schema.Finite),
});
export type ThreadUsageContext = typeof ThreadUsageContext.Type;

export const ThreadUsageGrowth = Schema.Struct({
  /** `recentMedianTokens / baselineMedianTokens`; null below 8 measured turns. */
  ratio: Schema.NullOr(Schema.Finite),
  /** Median context of measured turns 3 to 7. */
  baselineMedianTokens: Schema.NullOr(Schema.Finite),
  /** Median context of the last 5 measured turns. */
  recentMedianTokens: Schema.NullOr(Schema.Finite),
  /** Finished turns with a context measurement. */
  measuredTurns: NonNegativeInt,
  /** `ratio <= 1.2`; null below 20 measured turns. */
  withinTarget: Schema.NullOr(Schema.Boolean),
});
export type ThreadUsageGrowth = typeof ThreadUsageGrowth.Type;

export const ThreadUsageTurn = Schema.Struct({
  /** The run's position in its thread. */
  turn: PositiveInt,
  runId: RunId,
  status: OrchestrationV2RunStatus,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  providerInstanceId: Schema.String,
  driver: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  tokenStatus: Schema.Literals(["complete", "partial", "unavailable"]),
  inputTokens: Schema.NullOr(NonNegativeInt),
  cachedInputTokens: Schema.NullOr(NonNegativeInt),
  outputTokens: Schema.NullOr(NonNegativeInt),
  /** Tokens in the context window when the turn last reported. */
  contextUsedTokens: Schema.NullOr(NonNegativeInt),
  contextMaxTokens: Schema.NullOr(PositiveInt),
});
export type ThreadUsageTurn = typeof ThreadUsageTurn.Type;

const summaryFields = {
  threadId: ThreadId,
  link: Schema.optional(Schema.String),
  title: Schema.String,
  archived: Schema.Boolean,
  lastTurnAt: Schema.NullOr(IsoDateTime),
  totals: ThreadUsageTotals,
  latestContext: Schema.NullOr(ThreadUsageContext),
  growth: ThreadUsageGrowth,
};

export const ThreadUsageSummary = Schema.Struct(summaryFields);
export type ThreadUsageSummary = typeof ThreadUsageSummary.Type;

export const ThreadUsageReport = Schema.Struct({
  ...summaryFields,
  /** The newest turns, oldest first. */
  series: Schema.Array(ThreadUsageTurn),
  /** Turns older than `series`; totals and growth still count them. */
  omittedTurns: NonNegativeInt,
});
export type ThreadUsageReport = typeof ThreadUsageReport.Type;

export const ProjectThreadUsageReport = Schema.Struct({
  projectId: ProjectId,
  /** Threads with at least one turn, including those past `limit`. */
  totalThreads: NonNegativeInt,
  totals: ThreadUsageTotals,
  threads: Schema.Array(ThreadUsageSummary),
});
export type ProjectThreadUsageReport = typeof ProjectThreadUsageReport.Type;

export const OrchestratorMcpThreadUsageInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: Schema.optional(
    ThreadId.annotate({ description: "Report this thread. Omit both ids for this thread." }),
  ),
  projectId: Schema.optional(
    ProjectId.annotate({ description: "List this project's threads instead of one thread." }),
  ),
  turnLimit: Schema.optional(
    clampedPositiveInt(THREAD_USAGE_MAX_LIMIT).annotate({
      description: "With a thread: turns in `series`. Default 20, max 100.",
    }),
  ),
  limit: Schema.optional(
    clampedPositiveInt(THREAD_USAGE_MAX_LIMIT).annotate({
      description: "With `projectId`: threads listed. Default 20, max 100.",
    }),
  ),
  sort: Schema.optional(
    ThreadUsageSort.annotate({
      description: "With `projectId`: highest first. Default `recent`.",
    }),
  ),
});
export type OrchestratorMcpThreadUsageInput = typeof OrchestratorMcpThreadUsageInput.Type;

/** `thread` for a thread request, `project` for a project request. */
export const OrchestratorMcpThreadUsageResult = Schema.Struct({
  thread: Schema.optional(ThreadUsageReport),
  project: Schema.optional(ProjectThreadUsageReport),
});
export type OrchestratorMcpThreadUsageResult = typeof OrchestratorMcpThreadUsageResult.Type;
