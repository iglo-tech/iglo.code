import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { isNativeMaintenanceCommand } from "./CommandPolicy.ts";

// Resume is stored as a notification. Decide from the command before that distinction is lost.
export function watchControl(
  command: OrchestrationV2ServerCommand,
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  switch (command.type) {
    case "thread.stop":
      return command.stoppedBy === undefined ? "stop" : "agent-stop";
    case "queue.resume":
    case "queued-run.start":
      return "resume";
    case "message.dispatch":
      if (command.manualContinuationOfRunId !== undefined) return "resume";
      if (
        command.notification === undefined &&
        command.delegatedCompletion === undefined &&
        command.scheduledTaskId === undefined &&
        command.restartContinuationOfRunId === undefined &&
        command.usageLimitContinuationOfRunId === undefined &&
        !isNativeMaintenanceCommand(command) &&
        !events.some(
          (event) =>
            event.type === "run.created" &&
            event.payload.userMessageId === command.messageId &&
            event.payload.queueHeld === true,
        )
      )
        return "resume";
  }
  return undefined;
}

export const ThreadSignalEvent = Schema.Literals(["blocked", "decision", "done", "resolved"]);
export type ThreadSignalEvent = typeof ThreadSignalEvent.Type;
export const ThreadWatchEvent = Schema.Union([
  ThreadSignalEvent,
  Schema.Literals(["failed", "interrupted", "settled", "archived", "stopped"]),
]);
type ThreadWatchEvent = typeof ThreadWatchEvent.Type;

export const THREAD_WATCH_BATCH_MS = 15_000;
export const THREAD_WATCH_MESSAGE_PREFIX = "message:thread-watch:";
const COORDINATOR_CONTEXT_TOKENS = 150_000;
const LEAD_CONTEXT_TOKENS = 250_000;

type WatchThread = Pick<
  OrchestrationV2AppThread,
  | "lineage"
  | "linkOrigin"
  | "delegatedFrom"
  | "handoff"
  | "projectId"
  | "deletedAt"
  | "archivedAt"
  | "settledAt"
  | "settledOverride"
>;

export const isLocalTopLevel = (thread: WatchThread) =>
  thread.lineage.parentThreadId === null &&
  thread.lineage.relationshipToParent === null &&
  thread.lineage.workflowStep !== true &&
  thread.linkOrigin === undefined &&
  thread.delegatedFrom === undefined &&
  thread.handoff?.state !== "departing" &&
  thread.handoff?.state !== "departed" &&
  thread.deletedAt === null;

export const watchThreadClosed = (thread: WatchThread) =>
  thread.archivedAt !== null || thread.settledAt !== null || thread.settledOverride === "settled";

export const watchPairAllowed = (
  watcher: OrchestrationV2ThreadShell,
  lead: OrchestrationV2ThreadShell,
) => isLocalTopLevel(watcher) && isLocalTopLevel(lead) && watcher.projectId === lead.projectId;

export interface WatchRow {
  readonly id: number;
  readonly watcher_id: ThreadId;
  readonly lead_id: ThreadId;
  readonly wake_on_done: 0 | 1;
  readonly manage_context: 0 | 1;
  readonly paused: 0 | 1;
  readonly failure: "failed" | "interrupted" | null;
  readonly event: ThreadWatchEvent | null;
  readonly summary: string | null;
  readonly updated_at: string | null;
  readonly pending_at: number | null;
  readonly observed_run_id: string | null;
}

// Only the watch worker supplies this context to a server message. Ack joins its command commit.
export class ThreadWatchWake extends Context.Reference<
  | {
      readonly watcherId: ThreadId;
      readonly rows: ReadonlyArray<number>;
    }
  | undefined
>("t3/ThreadWatchWake", { defaultValue: () => undefined }) {}

export const makeStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const byLead = (id: ThreadId) =>
    sql<WatchRow>`SELECT * FROM thread_watches WHERE lead_id = ${id}`;
  const byWatcher = (id: ThreadId) =>
    sql<WatchRow>`SELECT * FROM thread_watches WHERE watcher_id = ${id} ORDER BY id`;
  return {
    byLead,
    byWatcher,
    all: sql<WatchRow>`SELECT * FROM thread_watches ORDER BY id`,
    add: (
      watcher: ThreadId,
      lead: ThreadId,
      wakeOnDone: boolean,
      manageContext: boolean,
      baseline: string | null,
    ) =>
      sql`INSERT INTO thread_watches (watcher_id, lead_id, wake_on_done, manage_context, observed_run_id)
        VALUES (${watcher}, ${lead}, ${Number(wakeOnDone)}, ${Number(manageContext)}, ${baseline})
        ON CONFLICT(lead_id) DO UPDATE SET
          wake_on_done = excluded.wake_on_done, manage_context = excluded.manage_context,
          pending_at = CASE WHEN event = 'done' AND excluded.wake_on_done = 0 THEN NULL ELSE pending_at END`,
    remove: (watcher: ThreadId, lead: ThreadId) =>
      sql`DELETE FROM thread_watches WHERE watcher_id = ${watcher} AND lead_id = ${lead} RETURNING id`,
    removeThread: (id: ThreadId) =>
      sql`DELETE FROM thread_watches WHERE watcher_id = ${id} OR lead_id = ${id}`,
    quiet: (watcher: ThreadId) =>
      sql`UPDATE thread_watches SET pending_at = NULL WHERE watcher_id = ${watcher} AND pending_at IS NOT NULL`,
    acknowledge: (watcher: ThreadId, rows: ReadonlyArray<number>) =>
      sql`UPDATE thread_watches SET pending_at = NULL WHERE watcher_id = ${watcher} AND id IN ${sql.in(rows)}`,
    clearStatus: (id: number) =>
      sql`UPDATE thread_watches SET event = NULL, summary = NULL, updated_at = NULL, pending_at = NULL
          WHERE id = ${id} AND event IN ('failed', 'interrupted', 'archived', 'settled')`,
    record: (input: {
      readonly row: WatchRow;
      readonly event: ThreadWatchEvent;
      readonly summary: string;
      readonly now: number;
      readonly wake: boolean;
      readonly runId?: string;
      readonly failure?: "failed" | "interrupted";
    }) =>
      sql`UPDATE thread_watches SET
        event = ${input.event}, summary = ${input.summary}, failure = ${input.failure ?? null},
        updated_at = ${DateTime.formatIso(DateTime.makeUnsafe(input.now))},
        pending_at = ${input.wake ? (input.row.pending_at ?? input.now + THREAD_WATCH_BATCH_MS) : null},
        observed_run_id = coalesce(${input.runId ?? null}, observed_run_id)
        WHERE id = ${input.row.id} AND event IS NOT 'stopped' RETURNING id`,
  };
});

export const managedWatchContext = Effect.fn("ThreadWatch.managedContext")(function* (
  threadId: ThreadId,
) {
  const client = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(client)) return undefined;
  const sql = client.value;
  const [row] = yield* sql<{ readonly tokens: number | null }>`
    SELECT CASE WHEN paused = 1 AND watcher_id = ${threadId} THEN NULL
                WHEN watcher_id = ${threadId} THEN ${COORDINATOR_CONTEXT_TOKENS}
                WHEN event IN ('done', 'stopped') THEN NULL
                ELSE ${LEAD_CONTEXT_TOKENS} END AS tokens
    FROM thread_watches
    WHERE manage_context = 1 AND (watcher_id = ${threadId} OR lead_id = ${threadId})
    ORDER BY tokens DESC LIMIT 1
  `;
  return row === undefined ? undefined : row.tokens;
});
