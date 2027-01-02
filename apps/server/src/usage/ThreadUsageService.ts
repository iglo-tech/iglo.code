// Fork: token and context usage per thread, read from the orchestration projections. Unlike
// UsageService, which prices provider transcript files per day, this answers per thread.
import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectThreadUsageReport,
  ThreadUsageContext,
  ThreadUsageGrowth,
  ThreadUsageReport,
  ThreadUsageSort,
  ThreadUsageSummary,
  ThreadUsageTotals,
  ThreadUsageTurn,
} from "@t3tools/contracts/threadUsage";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProgressBuffer from "../orchestration-v2/ProgressBuffer.ts";

/** 1-based positions among measured turns: the early turns a long-lived topic is compared with. */
const BASELINE_FIRST_TURN = 3;
const BASELINE_LAST_TURN = 7;
const RECENT_TURNS = 5;
const MIN_MEASURED_TURNS = BASELINE_LAST_TURN + 1;
const TARGET_SERIES_TURNS = 20;
const TARGET_RATIO = 1.2;

export class ThreadUsageError extends Schema.TaggedError<ThreadUsageError>()("ThreadUsageError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Could not read thread usage.";
  }
}

export class ThreadUsageService extends Context.Service<
  ThreadUsageService,
  {
    /** `None` when the thread does not exist or was deleted. */
    readonly threadUsage: (input: {
      readonly threadId: ThreadId;
      readonly turnLimit: number;
    }) => Effect.Effect<Option.Option<ThreadUsageReport>, ThreadUsageError>;
    readonly projectUsage: (input: {
      readonly projectId: ProjectId;
      readonly sort: ThreadUsageSort;
      readonly limit: number;
    }) => Effect.Effect<ProjectThreadUsageReport, ThreadUsageError>;
  }
>()("t3/usage/ThreadUsageService") {}

interface ThreadRow {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly archivedAt: string | null;
  readonly activeProviderThreadId: string | null;
  readonly sessionUsedTokens: number | null;
  readonly sessionMaxTokens: number | null;
}

/** One provider turn of a run; a run has several after retries, restarts or goal continuations. */
interface ProviderTurnRow {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly turn: number;
  readonly status: OrchestrationV2RunStatus;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly providerInstanceId: string;
  readonly requestedModel: string | null;
  readonly providerThreadId: string;
  readonly driver: string | null;
  readonly reportedModel: string | null;
  readonly usageStatus: "complete" | "partial" | "unavailable" | null;
  readonly inputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly outputTokens: number | null;
  readonly usedTokens: number | null;
  readonly maxTokens: number | null;
  readonly endUsedTokens: number | null;
  readonly endMaxTokens: number | null;
}

const sumKnown = (values: ReadonlyArray<number | null>) =>
  values.reduce<number | null>((sum, value) => (value === null ? sum : (sum ?? 0) + value), null);

const positive = (value: number | null) => (value !== null && value > 0 ? value : null);

function context(usedTokens: number | null, maxTokens: number | null): ThreadUsageContext | null {
  if (positive(usedTokens) === null) return null;
  const max = positive(maxTokens);
  return {
    usedTokens: usedTokens!,
    maxTokens: max,
    usedPercent: max === null ? null : Math.round((usedTokens! / max) * 1000) / 10,
  };
}

const measurement = (row: ProviderTurnRow) =>
  context(row.usedTokens, row.maxTokens) ?? context(row.endUsedTokens, row.endMaxTokens);

function turnFromRows(rows: ReadonlyArray<ProviderTurnRow>): ThreadUsageTurn {
  const last = rows.at(-1)!;
  const measured = rows.map(measurement).findLast((value) => value !== null) ?? null;
  const inputTokens = sumKnown(rows.map((row) => row.inputTokens));
  const outputTokens = sumKnown(rows.map((row) => row.outputTokens));
  return {
    turn: last.turn,
    runId: last.runId,
    status: last.status,
    startedAt: last.startedAt,
    completedAt: last.completedAt,
    providerInstanceId: last.providerInstanceId,
    driver: last.driver,
    model: last.reportedModel ?? last.requestedModel,
    tokenStatus: rows.every((row) => row.usageStatus === "complete")
      ? "complete"
      : inputTokens === null && outputTokens === null
        ? "unavailable"
        : "partial",
    inputTokens,
    cachedInputTokens: sumKnown(rows.map((row) => row.cachedInputTokens)),
    outputTokens,
    contextUsedTokens: measured?.usedTokens ?? null,
    contextMaxTokens: measured?.maxTokens ?? null,
  };
}

function totalsOf(
  parts: ReadonlyArray<
    Pick<ThreadUsageTotals, "inputTokens" | "cachedInputTokens" | "outputTokens"> & {
      readonly turns: number;
      readonly turnsWithTokens: number;
    }
  >,
): ThreadUsageTotals {
  return {
    turns: parts.reduce((sum, part) => sum + part.turns, 0),
    turnsWithTokens: parts.reduce((sum, part) => sum + part.turnsWithTokens, 0),
    inputTokens: sumKnown(parts.map((part) => part.inputTokens)),
    cachedInputTokens: sumKnown(parts.map((part) => part.cachedInputTokens)),
    outputTokens: sumKnown(parts.map((part) => part.outputTokens)),
  };
}

function median(values: ReadonlyArray<number>) {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

const FINISHED = new Set<OrchestrationV2RunStatus>([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
]);

/** Whether a thread's context stays flat as it ages. `turns` are in thread order. */
export function contextGrowth(
  turns: ReadonlyArray<Pick<ThreadUsageTurn, "status" | "contextUsedTokens">>,
): ThreadUsageGrowth {
  const measured = turns.flatMap((turn) =>
    FINISHED.has(turn.status) && turn.contextUsedTokens !== null ? [turn.contextUsedTokens] : [],
  );
  if (measured.length < MIN_MEASURED_TURNS) {
    return {
      ratio: null,
      baselineMedianTokens: null,
      recentMedianTokens: null,
      measuredTurns: measured.length,
      withinTarget: null,
    };
  }
  const baseline = median(measured.slice(BASELINE_FIRST_TURN - 1, BASELINE_LAST_TURN));
  const recent = median(measured.slice(-RECENT_TURNS));
  return {
    ratio: Math.round((recent / baseline) * 1000) / 1000,
    baselineMedianTokens: baseline,
    recentMedianTokens: recent,
    measuredTurns: measured.length,
    withinTarget: measured.length < TARGET_SERIES_TURNS ? null : recent <= baseline * TARGET_RATIO,
  };
}

function summarize(thread: ThreadRow, rows: ReadonlyArray<ProviderTurnRow>) {
  const turns = [...Map.groupBy(rows, (row) => row.runId).values()].map(turnFromRows);
  const newest = turns.at(-1);
  // The same precedence as the context meter: the active session's newest turn report, then its own.
  const active = rows.findLast(
    (row) =>
      row.providerThreadId === thread.activeProviderThreadId &&
      context(row.usedTokens, row.maxTokens) !== null,
  );
  const summary: ThreadUsageSummary = {
    threadId: thread.threadId,
    title: thread.title,
    archived: thread.archivedAt !== null,
    lastTurnAt: newest?.completedAt ?? newest?.startedAt ?? null,
    totals: totalsOf(
      turns.map((turn) => ({
        ...turn,
        turns: 1,
        turnsWithTokens: turn.tokenStatus === "unavailable" ? 0 : 1,
      })),
    ),
    latestContext:
      active === undefined
        ? context(thread.sessionUsedTokens, thread.sessionMaxTokens)
        : context(active.usedTokens, active.maxTokens),
    growth: contextGrowth(turns),
  };
  return { summary, turns };
}

const sortValue: Record<ThreadUsageSort, (summary: ThreadUsageSummary) => number | null> = {
  recent: () => 0,
  contextTokens: (summary) => summary.latestContext?.usedTokens ?? null,
  totalTokens: ({ totals }) => sumKnown([totals.inputTokens, totals.outputTokens]),
  growthRatio: (summary) => summary.growth.ratio,
};

/** Highest first, unknown values last; ties go to the most recently active thread. */
const compareBy = (sort: ThreadUsageSort) => (a: ThreadUsageSummary, b: ThreadUsageSummary) =>
  (sortValue[sort](b) ?? -1) - (sortValue[sort](a) ?? -1) ||
  (b.lastTurnAt ?? "").localeCompare(a.lastTurnAt ?? "") ||
  a.threadId.localeCompare(b.threadId);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const readThreads = (target: { threadId: ThreadId } | { projectId: ProjectId }) =>
    sql<ThreadRow>`
      SELECT
        t.thread_id AS "threadId",
        t.title AS "title",
        t.archived_at AS "archivedAt",
        t.active_provider_thread_id AS "activeProviderThreadId",
        json_extract(s.payload_json, '$.contextUsage.usedTokens') AS "sessionUsedTokens",
        json_extract(s.payload_json, '$.contextUsage.maxTokens') AS "sessionMaxTokens"
      FROM orchestration_v2_projection_threads AS t
      LEFT JOIN orchestration_v2_projection_provider_threads AS s
        ON s.provider_thread_id = t.active_provider_thread_id
      WHERE ${"threadId" in target ? sql`t.thread_id = ${target.threadId}` : sql`t.project_id = ${target.projectId}`}
        AND t.deleted_at IS NULL
    `;

  // Reads only the numbers it needs; CROSS JOIN keeps SQLite on the thread, run and attempt indexes.
  // A run without a provider turn has no row. A project read covers every turn of every thread:
  // totals, sorting and growth need them all, so only the returned threads are bounded.
  const readTurns = (target: { threadId: ThreadId } | { projectId: ProjectId }) =>
    sql<ProviderTurnRow>`
      SELECT
        r.thread_id AS "threadId",
        r.run_id AS "runId",
        r.ordinal AS "turn",
        r.status AS "status",
        json_extract(r.payload_json, '$.startedAt') AS "startedAt",
        r.completed_at AS "completedAt",
        json_extract(r.payload_json, '$.providerInstanceId') AS "providerInstanceId",
        json_extract(r.payload_json, '$.modelSelection.model') AS "requestedModel",
        p.provider_thread_id AS "providerThreadId",
        s.driver AS "driver",
        json_extract(p.payload_json, '$.model') AS "reportedModel",
        json_extract(p.payload_json, '$.turnTokenUsage.usageStatus') AS "usageStatus",
        json_extract(p.payload_json, '$.turnTokenUsage.inputTokens') AS "inputTokens",
        json_extract(p.payload_json, '$.turnTokenUsage.cachedInputTokens') AS "cachedInputTokens",
        json_extract(p.payload_json, '$.turnTokenUsage.outputTokens') AS "outputTokens",
        json_extract(p.payload_json, '$.tokenUsage.usedTokens') AS "usedTokens",
        json_extract(p.payload_json, '$.tokenUsage.maxTokens') AS "maxTokens",
        json_extract(p.payload_json, '$.endContextUsage.usedTokens') AS "endUsedTokens",
        json_extract(p.payload_json, '$.endContextUsage.maxTokens') AS "endMaxTokens"
      FROM orchestration_v2_projection_threads AS t
      CROSS JOIN orchestration_v2_projection_runs AS r ON r.thread_id = t.thread_id
      CROSS JOIN orchestration_v2_projection_run_attempts AS a ON a.run_id = r.run_id
      CROSS JOIN orchestration_v2_projection_provider_turns AS p ON p.run_attempt_id = a.attempt_id
      LEFT JOIN orchestration_v2_projection_provider_threads AS s
        ON s.provider_thread_id = p.provider_thread_id
      WHERE ${"threadId" in target ? sql`t.thread_id = ${target.threadId}` : sql`t.project_id = ${target.projectId}`}
        AND t.deleted_at IS NULL
        AND json_extract(p.payload_json, '$.promptDropped') IS NOT 1
      ORDER BY r.thread_id, r.ordinal, a.attempt_ordinal, p.ordinal
    `;

  const read = (target: { threadId: ThreadId } | { projectId: ProjectId }) =>
    ProgressBuffer.flush(sql, "threadId" in target ? target.threadId : undefined).pipe(
      Effect.andThen(Effect.all([readThreads(target), readTurns(target)])),
      Effect.mapError((cause) => new ThreadUsageError({ cause })),
    );

  return ThreadUsageService.of({
    threadUsage: Effect.fn("ThreadUsageService.threadUsage")(function* (input) {
      const [threads, rows] = yield* read({ threadId: input.threadId });
      return Option.map(Option.fromNullishOr(threads[0]), (thread): ThreadUsageReport => {
        const { summary, turns } = summarize(thread, rows);
        const series = turns.slice(-input.turnLimit);
        return { ...summary, series, omittedTurns: turns.length - series.length };
      });
    }),
    projectUsage: Effect.fn("ThreadUsageService.projectUsage")(function* (input) {
      const [threads, rows] = yield* read({ projectId: input.projectId });
      const rowsByThread = Map.groupBy(rows, (row) => row.threadId);
      const summaries = threads.flatMap((thread) => {
        const own = rowsByThread.get(thread.threadId);
        return own === undefined ? [] : [summarize(thread, own).summary];
      });
      return {
        projectId: input.projectId,
        totalThreads: summaries.length,
        totals: totalsOf(summaries.map((summary) => summary.totals)),
        threads: summaries.toSorted(compareBy(input.sort)).slice(0, input.limit),
      };
    }),
  });
});

export const layer = Layer.effect(ThreadUsageService, make);
