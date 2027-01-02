#!/usr/bin/env bun

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { BotCardRecord } from "@t3tools/contracts/bots";
import type { UsageTokenTotals } from "@t3tools/contracts/usage";
import { parseTimestampMs, tokenCount } from "@t3tools/provider-core/server/usage";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as SqlClient from "effect/sql/SqlClient";

import { readFleetConnection } from "../src/FleetSettings.ts";
import { makeClient } from "../src/bots/WorkerdBotsClient.ts";
import { recordedTurnTotals } from "../src/usage/recordedTurnUsage.ts";

const HELP = `Reports what each bot task cost, in tokens and time. Databases are opened read-only.

TASK. One bot worker thread (marked as a bot in the database, or registered for a bot in workerd)
plus every thread it started: delegated subagents, provider-native subagents, launched threads and
tasks delegated to a linked environment, with their descendants. A worker started by another worker
is a task of its own, so every thread counts in one task. Forks are not followed. Pass --db once per
environment to follow linked tasks; children found in no database are listed as missing.

FOLLOW-UPS. Later requests in the same worker thread belong to the same task: their tokens are
included and "requests" counts them. Card answers sent before v1.9.0 are not marked as such, so
"requests" misses them.

TIME. From the first message in the worker thread to its first done card. Without a done card (or
without --fleet-home), to the end of the worker thread's last completed run. "until" names which.
This is elapsed time: it includes waiting for the user or for quota, and follow-ups sent before
that end.

TOKENS. Each provider turn's stored turnTokenUsage, the total over all model requests of that turn.
The stored tokenUsage is only the newest request's context size and is never summed. Stored input
includes cache reads and writes, so they are subtracted to get uncached input. Codex subagents
report their own turns, which their parent's do not include. Claude reports native subagents and
compaction only as input and output on the parent turn, with no cache split: see "unsplit".

GAPS. "no usage" counts ended turns whose provider reported no tokens. Their cost is unknown, not
zero, and is missing from the sums. "partial" turns (failed or stopped) are in the sums but may be
too low. "hidden" turns ran native subagents whose tokens the provider did not report (Antigravity),
so only the main agent is in the sums. Runs that never reached a provider are not turns.

SUMMARY. Median and p90 are nearest-rank, over tasks. "finished" has a done card or a closed bot
thread; "idle" has neither but nothing runs; "active" still runs and is left out.`;

const ACTIVE_RUNS = ["preparing", "queued", "starting", "running", "waiting"];

interface ThreadRow {
  readonly threadId: string;
  readonly isBot: number;
  readonly parentId: string | null;
  readonly launchedFromId: string | null;
  readonly delegatedFromId: string | null;
  readonly requestedAt: string | null;
  readonly requests: number;
  readonly lastResultAt: string | null;
  readonly activeRuns: number;
}

interface TurnRow {
  readonly turnId: string;
  readonly threadId: string;
  readonly driver: string | null;
  readonly model: string | null;
  readonly inputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly cacheCreationTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly otherInputTokens: number | null;
  readonly otherOutputTokens: number | null;
  readonly usageStatus: string | null;
  readonly hasSubagents: number | null;
}

const readDatabase = Effect.fn("readDatabase")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* sql<ThreadRow>`
    SELECT
      t.thread_id AS "threadId",
      json_extract(t.payload_json, '$.bot') IS NOT NULL AS "isBot",
      CASE WHEN json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
        THEN json_extract(t.payload_json, '$.lineage.parentThreadId') END AS "parentId",
      json_extract(t.payload_json, '$.launchedFrom.threadId') AS "launchedFromId",
      json_extract(t.payload_json, '$.delegatedFrom.threadId') AS "delegatedFromId",
      (SELECT min(m.created_at) FROM orchestration_v2_projection_messages AS m
        WHERE m.thread_id = t.thread_id AND m.role = 'user') AS "requestedAt",
      (SELECT count(*) FROM orchestration_v2_projection_messages AS m
        WHERE m.thread_id = t.thread_id AND m.role = 'user'
          AND (json_extract(m.payload_json, '$.createdBy') = 'user'
            OR json_extract(m.payload_json, '$.context.botReplyTo') IS NOT NULL)) AS "requests",
      (SELECT max(r.completed_at) FROM orchestration_v2_projection_runs AS r
        WHERE r.thread_id = t.thread_id AND r.status = 'completed') AS "lastResultAt",
      (SELECT count(*) FROM orchestration_v2_projection_runs AS r
        WHERE r.thread_id = t.thread_id AND ${sql.in("r.status", ACTIVE_RUNS)}) AS "activeRuns"
    FROM orchestration_v2_projection_threads AS t
  `;
  const linked = yield* sql<{ readonly parentId: string; readonly threadId: string }>`
    SELECT thread_id AS "parentId", json_extract(payload_json, '$.remoteChild.threadId') AS "threadId"
    FROM orchestration_v2_projection_subagents
    WHERE json_extract(payload_json, '$.remoteChild.threadId') IS NOT NULL
  `;
  const turns = yield* sql<TurnRow>`
    SELECT
      p.provider_turn_id AS "turnId",
      p.thread_id AS "threadId",
      s.driver AS "driver",
      COALESCE(
        json_extract(p.payload_json, '$.model'),
        json_extract(p.payload_json, '$.turnTokenUsage.models[0]'),
        json_extract(r.payload_json, '$.modelSelection.model')
      ) AS "model",
      json_extract(p.payload_json, '$.turnTokenUsage.inputTokens') AS "inputTokens",
      json_extract(p.payload_json, '$.turnTokenUsage.cachedInputTokens') AS "cachedInputTokens",
      json_extract(p.payload_json, '$.turnTokenUsage.cacheCreationTokens') AS "cacheCreationTokens",
      json_extract(p.payload_json, '$.turnTokenUsage.outputTokens') AS "outputTokens",
      json_extract(p.payload_json, '$.turnTokenUsage.reasoningTokens') AS "reasoningTokens",
      json_extract(p.payload_json, '$.turnTokenUsage.otherUsage.inputTokens') AS "otherInputTokens",
      json_extract(p.payload_json, '$.turnTokenUsage.otherUsage.outputTokens') AS "otherOutputTokens",
      json_extract(p.payload_json, '$.turnTokenUsage.usageStatus') AS "usageStatus",
      json_extract(p.payload_json, '$.turnTokenUsage.hasSubagents') AS "hasSubagents"
    FROM orchestration_v2_projection_provider_turns AS p
    LEFT JOIN orchestration_v2_projection_provider_threads AS s
      ON s.provider_thread_id = p.provider_thread_id
    LEFT JOIN orchestration_v2_projection_run_attempts AS a ON a.attempt_id = p.run_attempt_id
    LEFT JOIN orchestration_v2_projection_runs AS r ON r.run_id = a.run_id
    WHERE p.status NOT IN ('pending', 'running')
  `;
  return { threads, linked, turns };
});
type DatabaseRows = Effect.Success<ReturnType<typeof readDatabase>>;

/** What workerd knows: which threads are bot workers, and the cards they posted. */
interface BotRecords {
  readonly workers: ReadonlyMap<string, "active" | "closed">;
  readonly cards: ReadonlyArray<Pick<BotCardRecord, "threadId" | "kind" | "createdAt">>;
}

const readBots = Effect.fn("readBots")(function* (baseDir: string) {
  const connection = yield* readFleetConnection(baseDir);
  const client = makeClient(yield* HttpClient.HttpClient, connection?.config);
  const { bots } = yield* client.list({ includeArchived: true });
  const registered = yield* Effect.forEach(bots, (bot) => client.threads(bot.id, "all"));
  return {
    workers: new Map(
      registered.flatMap(({ threads }) => threads.map((t) => [t.threadId, t.status] as const)),
    ),
    cards: (yield* client.cards({ status: "all" })).cards ?? [],
  } satisfies BotRecords;
});

const emptyCounts = () => ({
  turns: 0,
  turnsWithoutUsage: 0,
  partialTurns: 0,
  hiddenSubagentTurns: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  uncachedInputTokens: 0,
  outputTokens: 0,
  unsplitInputTokens: 0,
  unsplitOutputTokens: 0,
});
type Counts = ReturnType<typeof emptyCounts>;

function addTurn(counts: Counts, turn: TurnRow) {
  counts.turns += 1;
  if (turn.inputTokens === null && turn.outputTokens === null) {
    counts.turnsWithoutUsage += 1;
    return;
  }
  if (turn.usageStatus !== "complete") counts.partialTurns += 1;
  // Codex subagents have turns of their own.
  if (turn.hasSubagents === 1 && turn.otherInputTokens === null && turn.driver !== "codex")
    counts.hiddenSubagentTurns += 1;
  const totals: UsageTokenTotals = recordedTurnTotals(turn);
  counts.cacheReadTokens += totals.cachedInputTokens;
  counts.cacheWriteTokens += totals.cacheCreationTokens;
  counts.uncachedInputTokens += totals.uncachedInputTokens;
  counts.outputTokens += totals.outputTokens;
  counts.unsplitInputTokens += tokenCount(turn.otherInputTokens);
  counts.unsplitOutputTokens += tokenCount(turn.otherOutputTokens);
}

/** Each thread belongs to the nearest worker above it, so no turn counts in two tasks. */
export function botTasks(databases: ReadonlyArray<DatabaseRows>, bots: BotRecords) {
  const threads = new Map(databases.flatMap((d) => d.threads.map((t) => [t.threadId, t])));
  const turns = new Map(databases.flatMap((d) => d.turns.map((t) => [t.turnId, t])));
  const turnsByThread = Map.groupBy(turns.values(), (turn) => turn.threadId);
  const children = new Map<string, Set<string>>();
  const link = (parentId: string | null, threadId: string) => {
    if (parentId === null) return;
    const known = children.get(parentId);
    if (known === undefined) children.set(parentId, new Set([threadId]));
    else known.add(threadId);
  };
  for (const thread of threads.values()) {
    link(thread.parentId, thread.threadId);
    link(thread.launchedFromId, thread.threadId);
    link(thread.delegatedFromId, thread.threadId);
  }
  for (const { parentId, threadId } of databases.flatMap((d) => d.linked)) link(parentId, threadId);

  const workers = [...threads.values()].filter(
    (t) => t.isBot === 1 || bots.workers.has(t.threadId),
  );
  const claimed = new Set(workers.map((worker) => worker.threadId));
  return workers
    .map((worker) => {
      const members = [worker.threadId];
      for (const member of members) {
        for (const child of children.get(member) ?? []) {
          if (claimed.has(child)) continue;
          claimed.add(child);
          members.push(child);
        }
      }
      const known = members.filter((id) => threads.has(id));
      const totals = emptyCounts();
      const models = new Map<string, Counts & { driver: string; model: string }>();
      for (const turn of known.flatMap((id) => turnsByThread.get(id) ?? [])) {
        const driver = turn.driver ?? "unknown";
        const model = turn.model ?? "unknown";
        const key = `${driver} ${model}`;
        const counts = models.get(key) ?? { driver, model, ...emptyCounts() };
        models.set(key, counts);
        addTurn(counts, turn);
        addTurn(totals, turn);
      }
      const requestedAt = parseTimestampMs(worker.requestedAt);
      const doneAt = bots.cards
        .filter((card) => card.threadId === worker.threadId && card.kind === "done")
        .map((card) => card.createdAt)
        .filter((at) => requestedAt !== null && at >= requestedAt)
        .toSorted((a, b) => a - b)[0];
      const endedAt = doneAt ?? parseTimestampMs(worker.lastResultAt);
      const active = known.some((id) => threads.get(id)!.activeRuns > 0);
      const reported = doneAt !== undefined || bots.workers.get(worker.threadId) === "closed";
      return {
        threadId: worker.threadId,
        requestedAt: worker.requestedAt,
        // `idle`: nothing runs, but no done card or closed thread says the work is finished.
        state: active ? "active" : reported ? "finished" : "idle",
        requests: Math.max(1, worker.requests),
        threadIds: known,
        threads: known.length,
        missingThreads: members.length - known.length,
        ...totals,
        minutes:
          requestedAt === null || endedAt === null
            ? null
            : Math.round((endedAt - requestedAt) / 6_000) / 10,
        until: doneAt !== undefined ? "done card" : endedAt !== null ? "last result" : "no result",
        models: [...models.values()],
      };
    })
    .toSorted((a, b) => (a.requestedAt ?? "").localeCompare(b.requestedAt ?? ""));
}
type BotTask = ReturnType<typeof botTasks>[number];

const COLUMNS = [
  ["requests", "requests"],
  ["threads", "threads"],
  ["missing", "missingThreads"],
  ["turns", "turns"],
  ["no usage", "turnsWithoutUsage"],
  ["partial", "partialTurns"],
  ["hidden", "hiddenSubagentTurns"],
  ["cache read", "cacheReadTokens"],
  ["cache write", "cacheWriteTokens"],
  ["uncached in", "uncachedInputTokens"],
  ["output", "outputTokens"],
  ["unsplit in", "unsplitInputTokens"],
  ["unsplit out", "unsplitOutputTokens"],
  ["minutes", "minutes"],
] as const;

/** Nearest rank, so the result is always a measured task. */
function percentile(values: ReadonlyArray<number>, share: number) {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] ?? null;
}

const distribution = (tasks: ReadonlyArray<BotTask>, share: number) =>
  COLUMNS.map(([, key]) =>
    percentile(
      tasks.flatMap((task) => task[key] ?? []),
      share,
    ),
  );

const table = (rows: ReadonlyArray<ReadonlyArray<string | number | null>>) =>
  rows
    .toSpliced(
      1,
      0,
      rows[0]!.map(() => "---"),
    )
    .map((row) => `| ${row.map((cell) => cell ?? "-").join(" | ")} |`)
    .join("\n");

function report(tasks: ReadonlyArray<BotTask>) {
  const settled = tasks.filter((task) => task.state !== "active");
  const finished = settled.filter((task) => task.state === "finished");
  const names = COLUMNS.map(([name]) => name);
  const models = tasks.flatMap((task) =>
    task.models.map((m) => [
      task.threadId,
      m.driver,
      m.model,
      m.turns,
      m.turnsWithoutUsage,
      m.cacheReadTokens,
      m.cacheWriteTokens,
      m.uncachedInputTokens,
      m.outputTokens,
      m.unsplitInputTokens,
      m.unsplitOutputTokens,
    ]),
  );
  return [
    `${tasks.length} bot tasks: ${finished.length} finished, ${settled.length - finished.length} idle, ${tasks.length - settled.length} active.`,
    table([
      ["task", "state", ...names, "until"],
      ...tasks.map((task) => [
        task.threadId,
        task.state,
        ...COLUMNS.map(([, key]) => task[key]),
        task.until,
      ]),
      ["median, finished", "", ...distribution(finished, 0.5), ""],
      ["p90, finished", "", ...distribution(finished, 0.9), ""],
      ["median, finished + idle", "", ...distribution(settled, 0.5), ""],
      ["p90, finished + idle", "", ...distribution(settled, 0.9), ""],
    ]),
    table([
      [
        "task",
        "provider",
        "model",
        "turns",
        "no usage",
        "cache read",
        "cache write",
        "uncached in",
        "output",
        "unsplit in",
        "unsplit out",
      ],
      ...models,
    ]),
  ].join("\n\n");
}

const encodeJson = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));

const botTaskUsage = Command.make(
  "bot-task-usage",
  {
    databases: Flag.String("db").pipe(
      Flag.atLeast(1),
      Flag.withDescription(
        "A statev2.sqlite file, live or copied. Repeat for linked environments.",
      ),
    ),
    fleetHome: Flag.String("fleet-home").pipe(
      Flag.optional,
      Flag.withDescription("iglo.code home whose fleet.json connects to workerd, for bot cards."),
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Print every task as JSON."),
    ),
  },
  Effect.fn("botTaskUsage")(function* ({ databases, fleetHome, json }) {
    const rows = yield* Effect.forEach(databases, (filename) =>
      readDatabase().pipe(
        Effect.provide(NodeSqliteClient.layer({ filename, readonly: true }), { local: true }),
      ),
    );
    const bots = Option.isSome(fleetHome)
      ? yield* readBots(fleetHome.value)
      : { workers: new Map(), cards: [] };
    const tasks = botTasks(rows, bots);
    yield* Console.log(json ? yield* encodeJson(tasks) : report(tasks));
  }),
).pipe(Command.withDescription(HELP));

if (import.meta.main) {
  Command.run(botTaskUsage, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, FetchHttpClient.layer]),
    NodeRuntime.runMain,
  );
}
