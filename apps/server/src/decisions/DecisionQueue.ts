import {
  CommandId,
  type Decision,
  DecisionId,
  DecisionOption,
  DecisionQueueError,
  type DecisionQueueSnapshot,
  type DecisionResolution,
  type DecisionStatus,
  MAX_DECISION_ANSWER_TEXT,
  MAX_DECISION_DEADLINE_MINUTES,
  MAX_DECISION_OPTIONS,
  MessageId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";

/** Resolved decisions a snapshot keeps after the open ones, newest first. */
const RESOLVED_HISTORY = 30;
/** History entries are summaries; the full text stays in storage and in the thread's message. */
const HISTORY_CONTEXT_CHARS = 280;
const HISTORY_ANSWER_CHARS = 500;
const MAX_QUESTION_LENGTH = 2_000;
const MAX_CONTEXT_LENGTH = 4_000;
const EXPIRY_RETRY_MS = 30_000;
const DELIVERY_FIRST_RETRY_MS = 2_000;
const DELIVERY_MAX_RETRY_MS = 5 * 60_000;
/** About an hour and a half of backoff; then the row records `gave_up` instead of retrying forever. */
const MAX_DELIVERY_ATTEMPTS = 20;

export interface DecisionSubmitInput {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly question: string;
  readonly context?: string | undefined;
  readonly options: ReadonlyArray<DecisionOption>;
  readonly recommendedOptionId: string;
  readonly defaultOptionId: string;
  readonly deadlineMinutes: number;
}

export type DecisionSubmitResult =
  | {
      readonly status: "open";
      readonly decision: Decision;
      readonly openCount: number;
      readonly limit: number;
    }
  | {
      readonly status: "rejected";
      readonly reason: "queue_full";
      readonly openCount: number;
      readonly limit: number;
    };

/** Only the user answers: from the Inbox, or from an MCP client outside any thread. */
export interface DecisionAnswerRequest {
  readonly decisionId: DecisionId;
  readonly optionId?: string | undefined;
  readonly text?: string | undefined;
}

export interface DecisionListFilter {
  readonly threadId?: ThreadId | undefined;
  readonly status?: "open" | "resolved" | "all" | undefined;
}

/** Why a resolved decision was not sent, or `delivered`. Each is final for the attempt. */
export type DeliveryOutcome =
  | "delivered"
  | "thread_archived"
  | "thread_deleted"
  | "provider_disabled";
export type ThreadClosure = "archived" | "deleted";
export type ThreadChange = ThreadClosure | "unarchived";

/** The asking threads, as the queue sees them. */
export class DecisionThreads extends Context.Service<
  DecisionThreads,
  {
    readonly deliver: (decision: Decision) => Effect.Effect<DeliveryOutcome, DecisionQueueError>;
    readonly closedState: (
      threadId: ThreadId,
    ) => Effect.Effect<ThreadClosure | null, DecisionQueueError>;
    readonly changes: Stream.Stream<{
      readonly threadId: ThreadId;
      readonly change: ThreadChange;
    }>;
  }
>()("t3/decisions/DecisionQueue/DecisionThreads") {}

export class DecisionQueue extends Context.Service<
  DecisionQueue,
  {
    readonly submit: (
      input: DecisionSubmitInput,
    ) => Effect.Effect<DecisionSubmitResult, DecisionQueueError>;
    readonly answer: (input: DecisionAnswerRequest) => Effect.Effect<Decision, DecisionQueueError>;
    readonly withdraw: (input: {
      readonly decisionId: DecisionId;
      readonly threadId: ThreadId;
    }) => Effect.Effect<Decision, DecisionQueueError>;
    /** Withdraws a closed thread's open decisions, freeing their slots. */
    readonly withdrawThread: (
      threadId: ThreadId,
      state: ThreadClosure,
    ) => Effect.Effect<number, DecisionQueueError>;
    readonly list: (
      filter?: DecisionListFilter,
    ) => Effect.Effect<DecisionQueueSnapshot, DecisionQueueError>;
    readonly subscribe: Stream.Stream<DecisionQueueSnapshot, DecisionQueueError>;
    /** Resolves every open decision past its deadline as its default. */
    readonly expireDue: Effect.Effect<ReadonlyArray<Decision>, DecisionQueueError>;
    /** Sends every resolved, unsent decision; returns how many sends failed. */
    readonly deliverPending: Effect.Effect<number, DecisionQueueError>;
    /** Runs expiry, delivery, and thread-closure workers from stored rows until the scope closes. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/decisions/DecisionQueue") {}

interface DecisionRow {
  readonly decision_id: string;
  readonly thread_id: string;
  readonly project_id: string;
  readonly question: string;
  readonly context: string | null;
  readonly options_json: string;
  readonly recommended_option_id: string;
  readonly default_option_id: string;
  readonly created_at_ms: number;
  readonly deadline_at_ms: number;
  readonly status: string;
  readonly resolved_by: string | null;
  readonly answer_option_id: string | null;
  readonly answer_text: string | null;
  readonly resolved_at_ms: number | null;
}

const OptionsJson = Schema.fromJsonString(Schema.Array(DecisionOption));
const decodeOptions = Schema.decodeUnknownSync(OptionsJson);
const encodeOptionsJson = Schema.encodeEffect(OptionsJson);
const encodeOptions = (options: ReadonlyArray<DecisionOption>) =>
  encodeOptionsJson(options).pipe(
    Effect.mapError(() => invalid("The options could not be stored.")),
  );

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const clip = (text: string | null, max: number) =>
  text === null || text.length <= max ? text : `${text.slice(0, max - 1)}…`;

const toDecision = (row: DecisionRow): Decision => {
  const resolution: DecisionResolution | null =
    row.resolved_by === null || row.resolved_at_ms === null
      ? null
      : {
          by: row.resolved_by as DecisionResolution["by"],
          optionId: row.answer_option_id,
          text: row.answer_text,
          at: iso(row.resolved_at_ms),
        };
  return {
    id: row.decision_id as DecisionId,
    threadId: row.thread_id as ThreadId,
    projectId: row.project_id as ProjectId,
    question: row.question,
    context: row.context,
    options: decodeOptions(row.options_json),
    recommendedOptionId: row.recommended_option_id,
    defaultOptionId: row.default_option_id,
    createdAt: iso(row.created_at_ms),
    deadlineAt: iso(row.deadline_at_ms),
    status: row.status as DecisionStatus,
    resolution,
  };
};

const toHistoryEntry = (row: DecisionRow): Decision => {
  const decision = toDecision(row);
  return {
    ...decision,
    context: clip(decision.context, HISTORY_CONTEXT_CHARS),
    resolution:
      decision.resolution === null
        ? null
        : { ...decision.resolution, text: clip(decision.resolution.text, HISTORY_ANSWER_CHARS) },
  };
};

const invalid = (message: string, decisionId?: DecisionId) =>
  new DecisionQueueError({
    code: "invalid_request",
    message,
    ...(decisionId === undefined ? {} : { decisionId }),
  });

const storageError = (cause: unknown) =>
  new DecisionQueueError({
    code: "storage",
    message: `The decision queue could not be read or written: ${cause instanceof Error ? cause.message : String(cause)}`,
  });

const closureNote = (state: ThreadClosure) =>
  state === "archived"
    ? "Withdrawn because its thread was archived."
    : "Withdrawn because its thread was deleted.";

const validateSubmit = Effect.fn("DecisionQueue.validateSubmit")(function* (
  input: DecisionSubmitInput,
) {
  const question = input.question.trim();
  if (question.length === 0) return yield* invalid("`question` is empty.");
  if (question.length > MAX_QUESTION_LENGTH)
    return yield* invalid(`\`question\` is longer than ${MAX_QUESTION_LENGTH} characters.`);
  const context = input.context?.trim() || null;
  if (context !== null && context.length > MAX_CONTEXT_LENGTH)
    return yield* invalid(`\`context\` is longer than ${MAX_CONTEXT_LENGTH} characters.`);
  if (input.options.length < 2 || input.options.length > MAX_DECISION_OPTIONS)
    return yield* invalid(`Give between 2 and ${MAX_DECISION_OPTIONS} options.`);
  const ids = new Set(input.options.map((option) => option.id));
  if (ids.size !== input.options.length) return yield* invalid("Option ids must be unique.");
  if (!ids.has(input.recommendedOptionId))
    return yield* invalid("`recommendedOptionId` must be one of the options' ids.");
  if (!ids.has(input.defaultOptionId))
    return yield* invalid("`defaultOptionId` must be one of the options' ids.");
  if (
    !Number.isInteger(input.deadlineMinutes) ||
    input.deadlineMinutes < 1 ||
    input.deadlineMinutes > MAX_DECISION_DEADLINE_MINUTES
  )
    return yield* invalid(
      `\`deadlineMinutes\` must be a whole number from 1 to ${MAX_DECISION_DEADLINE_MINUTES}.`,
    );
  return { question, context };
});

/**
 * A service-owned table, not a migration: fork migrations sit between upstream ones and every new
 * one shifts the upstream ids after it and the ledger reconcile each sync maps. No upstream code
 * reads this table. Change it only additively: a new column is an `ALTER TABLE … ADD COLUMN`
 * guarded by `pragma_table_info`, and existing columns keep their meaning.
 */
export const ensureSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_decisions (
      decision_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      question TEXT NOT NULL,
      context TEXT,
      options_json TEXT NOT NULL,
      recommended_option_id TEXT NOT NULL,
      default_option_id TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      deadline_at_ms INTEGER NOT NULL,
      status TEXT NOT NULL,
      resolved_by TEXT,
      answer_option_id TEXT,
      answer_text TEXT,
      resolved_at_ms INTEGER,
      delivered_at_ms INTEGER,
      delivery_note TEXT,
      delivery_attempts INTEGER NOT NULL DEFAULT 0
    )
  `;
  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('fork_decisions')
  `;
  if (!columns.some((column) => column.name === "delivery_attempts")) {
    yield* sql`
      ALTER TABLE fork_decisions ADD COLUMN delivery_attempts INTEGER NOT NULL DEFAULT 0
    `;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS fork_decisions_open_deadline
    ON fork_decisions (status, deadline_at_ms)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS fork_decisions_resolved ON fork_decisions (resolved_at_ms)
  `;
}).pipe(Effect.withSpan("DecisionQueue.ensureSchema"));

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureSchema.pipe(Effect.orDie);
  const settings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* DecisionThreads;
  // Snapshots re-read the table; subscribers only need the newest change signal.
  const changes = yield* PubSub.sliding<void>(1);
  // Wakes the expiry worker when a new deadline may be earlier than the one it sleeps toward.
  const deadlinesChanged = yield* Queue.sliding<void>(1);
  // Wakes the delivery worker, the only fiber that sends, so no decision is sent twice at once.
  const deliveriesPending = yield* Queue.sliding<void>(1);
  const changed = PubSub.publish(changes, undefined).pipe(Effect.asVoid);
  const notify = Effect.all([changed, Queue.offer(deadlinesChanged, undefined)]).pipe(
    Effect.asVoid,
  );
  const wakeDelivery = Queue.offer(deliveriesPending, undefined).pipe(Effect.asVoid);

  const readSettings = settings.getSettings.pipe(
    Effect.map((current) => ({
      enabled: current.decisionQueueEnabled,
      limit: current.decisionQueueLimit,
    })),
    Effect.mapError(storageError),
  );

  const countOpen = sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM fork_decisions WHERE status = 'open'
  `.pipe(
    Effect.map((rows) => rows[0]?.count ?? 0),
    Effect.mapError(storageError),
  );

  const readRow = (decisionId: DecisionId) =>
    sql<DecisionRow>`SELECT * FROM fork_decisions WHERE decision_id = ${decisionId}`.pipe(
      Effect.map((rows) => rows[0]),
      Effect.mapError(storageError),
    );

  const submit = Effect.fn("DecisionQueue.submit")(function* (input: DecisionSubmitInput) {
    const { enabled, limit } = yield* readSettings;
    if (!enabled) {
      return yield* new DecisionQueueError({
        code: "disabled",
        message:
          "The decision queue is turned off in this environment. Ask in chat, or proceed with your default.",
      });
    }
    const { question, context } = yield* validateSubmit(input);
    const now = yield* Clock.currentTimeMillis;
    const decisionId = DecisionId.make(`dec_${SecureRandom.uuidV4Unsafe().replaceAll("-", "")}`);
    const deadline = now + input.deadlineMinutes * 60_000;
    // One statement checks the limit and inserts, so concurrent submits cannot exceed it.
    const inserted = yield* sql<{ readonly decision_id: string }>`
      INSERT INTO fork_decisions (
        decision_id, thread_id, project_id, question, context, options_json,
        recommended_option_id, default_option_id, created_at_ms, deadline_at_ms, status
      )
      SELECT
        ${decisionId}, ${input.threadId}, ${input.projectId}, ${question}, ${context},
        ${yield* encodeOptions(input.options)}, ${input.recommendedOptionId}, ${input.defaultOptionId},
        ${now}, ${deadline}, 'open'
      WHERE (SELECT COUNT(*) FROM fork_decisions WHERE status = 'open') < ${limit}
      RETURNING decision_id
    `.pipe(Effect.mapError(storageError));
    const openCount = yield* countOpen;
    if (inserted.length === 0) {
      return { status: "rejected", reason: "queue_full", openCount, limit } as const;
    }
    yield* notify;
    const row = yield* readRow(decisionId);
    return {
      status: "open",
      decision: toDecision(row!),
      openCount,
      limit,
    } as const;
  });

  const notOpen = Effect.fn("DecisionQueue.notOpen")(function* (decisionId: DecisionId) {
    const row = yield* readRow(decisionId);
    if (row === undefined) {
      return yield* new DecisionQueueError({
        code: "not_found",
        message: `No decision ${decisionId} exists in this environment.`,
        decisionId,
      });
    }
    return yield* new DecisionQueueError({
      code: "not_open",
      message: `Decision ${decisionId} is already ${row.status}.`,
      decisionId,
    });
  });

  // Expiry only resolves rows; the delivery worker sends them, so a slow send holds up no expiry.
  const expireDue = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql<DecisionRow>`
      UPDATE fork_decisions
      SET status = 'expired', resolved_by = 'deadline', answer_option_id = default_option_id,
        resolved_at_ms = ${now}
      WHERE status = 'open' AND deadline_at_ms <= ${now}
      RETURNING *
    `.pipe(Effect.mapError(storageError));
    if (rows.length === 0) return [];
    yield* changed;
    yield* wakeDelivery;
    return rows.map(toDecision);
  }).pipe(Effect.withSpan("DecisionQueue.expireDue"));

  const answer = Effect.fn("DecisionQueue.answer")(function* (input: DecisionAnswerRequest) {
    const text = input.text?.trim() || null;
    const optionId = input.optionId?.trim() || null;
    if (text === null && optionId === null) {
      return yield* invalid("Answer with an option, a text, or both.", input.decisionId);
    }
    if (text !== null && text.length > MAX_DECISION_ANSWER_TEXT) {
      return yield* invalid(
        `The answer is longer than ${MAX_DECISION_ANSWER_TEXT} characters.`,
        input.decisionId,
      );
    }
    const current = yield* readRow(input.decisionId);
    if (current === undefined) return yield* notOpen(input.decisionId);
    const decision = toDecision(current);
    if (optionId !== null && !decision.options.some((option) => option.id === optionId)) {
      return yield* invalid(
        `Option \`${optionId}\` is not one of this decision's options.`,
        input.decisionId,
      );
    }
    const now = yield* Clock.currentTimeMillis;
    // A deadline that already passed wins over a late answer, as the expiry worker would.
    const rows = yield* sql<DecisionRow>`
      UPDATE fork_decisions
      SET status = 'answered', resolved_by = 'user', answer_option_id = ${optionId},
        answer_text = ${text}, resolved_at_ms = ${now}
      WHERE decision_id = ${input.decisionId} AND status = 'open' AND deadline_at_ms > ${now}
      RETURNING *
    `.pipe(Effect.mapError(storageError));
    const row = rows[0];
    if (row === undefined) {
      yield* expireDue;
      return yield* notOpen(input.decisionId);
    }
    yield* notify;
    yield* wakeDelivery;
    return toDecision(row);
  });

  const withdraw = Effect.fn("DecisionQueue.withdraw")(function* (input: {
    readonly decisionId: DecisionId;
    readonly threadId: ThreadId;
  }) {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql<DecisionRow>`
      UPDATE fork_decisions
      SET status = 'withdrawn', resolved_by = 'submitter', resolved_at_ms = ${now},
        delivered_at_ms = ${now}
      WHERE decision_id = ${input.decisionId} AND thread_id = ${input.threadId} AND status = 'open'
      RETURNING *
    `.pipe(Effect.mapError(storageError));
    const row = rows[0];
    if (row === undefined) {
      const existing = yield* readRow(input.decisionId);
      if (existing !== undefined && existing.thread_id !== input.threadId) {
        return yield* new DecisionQueueError({
          code: "not_found",
          message: `Decision ${input.decisionId} was not submitted by this thread.`,
          decisionId: input.decisionId,
        });
      }
      return yield* notOpen(input.decisionId);
    }
    yield* notify;
    return toDecision(row);
  });

  const withdrawThread = Effect.fn("DecisionQueue.withdrawThread")(function* (
    threadId: ThreadId,
    state: ThreadClosure,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql<{ readonly decision_id: string }>`
      UPDATE fork_decisions
      SET status = 'withdrawn', resolved_by = 'thread', answer_text = ${closureNote(state)},
        resolved_at_ms = ${now}, delivered_at_ms = ${now}, delivery_note = ${`thread_${state}`}
      WHERE thread_id = ${threadId} AND status = 'open'
      RETURNING decision_id
    `.pipe(Effect.mapError(storageError));
    if (rows.length > 0) yield* notify;
    return rows.length;
  });

  const list = Effect.fn("DecisionQueue.list")(function* (filter?: DecisionListFilter) {
    const { limit } = yield* readSettings;
    const openCount = yield* countOpen;
    const threadId = filter?.threadId ?? null;
    const status = filter?.status ?? "all";
    const open =
      status === "resolved"
        ? []
        : yield* sql<DecisionRow>`
            SELECT * FROM fork_decisions
            WHERE status = 'open' AND (${threadId} IS NULL OR thread_id = ${threadId})
            ORDER BY deadline_at_ms, created_at_ms
          `.pipe(Effect.mapError(storageError));
    const resolved =
      status === "open"
        ? []
        : yield* sql<DecisionRow>`
            SELECT * FROM fork_decisions
            WHERE status <> 'open' AND (${threadId} IS NULL OR thread_id = ${threadId})
            ORDER BY resolved_at_ms DESC
            LIMIT ${RESOLVED_HISTORY}
          `.pipe(Effect.mapError(storageError));
    return {
      limit,
      openCount,
      decisions: [...open.map(toDecision), ...resolved.map(toHistoryEntry)],
    } satisfies DecisionQueueSnapshot;
  });

  const subscribe: DecisionQueue["Service"]["subscribe"] = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribe before reading so a change during the first read is not lost.
      const subscription = yield* PubSub.subscribe(changes);
      const settingsChanges = yield* settings.subscribeChanges;
      return Stream.concat(
        Stream.fromEffect(list()),
        Stream.merge(
          Stream.fromSubscription(subscription),
          settingsChanges.pipe(
            Stream.map((current) => current.decisionQueueLimit),
            Stream.changes,
            Stream.map(() => undefined),
          ),
        ).pipe(Stream.mapEffect(() => list())),
      );
    }),
  );

  const markDelivered = Effect.fn("DecisionQueue.markDelivered")(function* (
    decisionId: DecisionId,
    outcome: DeliveryOutcome,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const note = outcome === "delivered" ? null : outcome;
    yield* sql`
      UPDATE fork_decisions SET delivered_at_ms = ${now}, delivery_note = ${note}
      WHERE decision_id = ${decisionId} AND delivered_at_ms IS NULL
    `.pipe(Effect.mapError(storageError));
  });

  const recordFailedAttempt = Effect.fn("DecisionQueue.recordFailedAttempt")(function* (
    decisionId: DecisionId,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql<{ readonly delivery_attempts: number }>`
      UPDATE fork_decisions SET delivery_attempts = delivery_attempts + 1
      WHERE decision_id = ${decisionId}
      RETURNING delivery_attempts
    `.pipe(Effect.mapError(storageError));
    if ((rows[0]?.delivery_attempts ?? 0) < MAX_DELIVERY_ATTEMPTS) return false;
    yield* sql`
      UPDATE fork_decisions SET delivered_at_ms = ${now}, delivery_note = 'gave_up'
      WHERE decision_id = ${decisionId}
    `.pipe(Effect.mapError(storageError));
    return true;
  });

  const reopenForUnarchivedThread = Effect.fn("DecisionQueue.reopenForUnarchivedThread")(function* (
    threadId: ThreadId,
  ) {
    const rows = yield* sql<{ readonly decision_id: string }>`
        UPDATE fork_decisions
        SET delivered_at_ms = NULL, delivery_note = NULL, delivery_attempts = 0
        WHERE thread_id = ${threadId} AND delivery_note = 'thread_archived'
        RETURNING decision_id
      `.pipe(Effect.mapError(storageError));
    if (rows.length > 0) yield* wakeDelivery;
  });

  // An unarchive that lands between a send seeing the thread archived and the write that records
  // it finds nothing to reopen, so the write checks again.
  const reopenIfUnarchived = (threadId: ThreadId) =>
    threads.closedState(threadId).pipe(
      Effect.flatMap((state) =>
        state === null ? reopenForUnarchivedThread(threadId) : Effect.void,
      ),
      Effect.catch((error) =>
        Effect.logWarning("checking whether a thread was unarchived failed", {
          threadId,
          error: error.message,
        }),
      ),
    );

  // Withdrawn rows are pending only when an unarchived thread still has to hear about them.
  const deliverPending = Effect.gen(function* () {
    const rows = yield* sql<DecisionRow>`
      SELECT * FROM fork_decisions
      WHERE status <> 'open' AND delivered_at_ms IS NULL
      ORDER BY resolved_at_ms
    `.pipe(Effect.mapError(storageError));
    let failed = 0;
    for (const decision of rows.map(toDecision)) {
      yield* threads.deliver(decision).pipe(
        Effect.flatMap((outcome) =>
          markDelivered(decision.id, outcome).pipe(
            Effect.andThen(
              outcome === "thread_archived" ? reopenIfUnarchived(decision.threadId) : Effect.void,
            ),
          ),
        ),
        Effect.catch((error) =>
          recordFailedAttempt(decision.id).pipe(
            Effect.tap((gaveUp) => {
              if (!gaveUp) failed++;
              return Effect.logWarning("delivering a decision to its thread failed", {
                decisionId: decision.id,
                threadId: decision.threadId,
                gaveUp,
                error: error.message,
              });
            }),
          ),
        ),
      );
    }
    return failed;
  }).pipe(Effect.withSpan("DecisionQueue.deliverPending"));

  // Sends until nothing is left; a failed send is retried with backoff, not only at startup.
  const deliveryLoop = Effect.gen(function* () {
    let failures = 0;
    while (true) {
      yield* Queue.clear(deliveriesPending);
      const failed = yield* deliverPending.pipe(
        Effect.catch((error) =>
          Effect.logWarning("reading undelivered decisions failed", { error: error.message }).pipe(
            Effect.as(1),
          ),
        ),
      );
      if (failed === 0) {
        failures = 0;
        yield* Queue.take(deliveriesPending);
        continue;
      }
      failures++;
      const delay = Math.min(DELIVERY_FIRST_RETRY_MS * 2 ** (failures - 1), DELIVERY_MAX_RETRY_MS);
      yield* Effect.raceFirst(Queue.take(deliveriesPending), Effect.sleep(Duration.millis(delay)));
    }
  });

  const nextDeadline = sql<{ readonly deadline: number | null }>`
    SELECT MIN(deadline_at_ms) AS deadline FROM fork_decisions WHERE status = 'open'
  `.pipe(
    Effect.map((rows) => rows[0]?.deadline ?? null),
    Effect.mapError(storageError),
  );

  // The stored deadlines are the truth: each pass expires what is due, then sleeps until the
  // earliest open deadline or until a write may have moved it.
  const expiryPass = Effect.gen(function* () {
    yield* Queue.clear(deadlinesChanged);
    yield* expireDue;
    return yield* nextDeadline;
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("expiring due decisions failed", { error: error.message }).pipe(
        Effect.andThen(Clock.currentTimeMillis),
        Effect.map((now) => now + EXPIRY_RETRY_MS),
      ),
    ),
  );

  const expiryLoop = Effect.gen(function* () {
    while (true) {
      const next = yield* expiryPass;
      const now = yield* Clock.currentTimeMillis;
      const wake = Queue.take(deadlinesChanged);
      yield* next === null
        ? wake
        : Effect.raceFirst(wake, Effect.sleep(Duration.millis(Math.max(0, next - now))));
    }
  });

  // Threads archived or deleted while the server was down hold slots no event will free, and
  // threads unarchived then (or just before a crash) still wait for what they missed.
  const sweepClosedThreads = Effect.gen(function* () {
    const rows = yield* sql<{ readonly thread_id: string }>`
      SELECT DISTINCT thread_id FROM fork_decisions
      WHERE status = 'open' OR delivery_note = 'thread_archived'
    `.pipe(Effect.mapError(storageError));
    for (const { thread_id } of rows) {
      const threadId = thread_id as ThreadId;
      yield* threads.closedState(threadId).pipe(
        Effect.flatMap((state) =>
          state === null ? reopenForUnarchivedThread(threadId) : withdrawThread(threadId, state),
        ),
        Effect.catch((error) =>
          Effect.logWarning("settling a closed or reopened thread's decisions failed", {
            threadId,
            error: error.message,
          }),
        ),
      );
    }
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("listing threads with open decisions failed", { error: error.message }),
    ),
  );

  const threadWatcher = Stream.runForEach(threads.changes, ({ threadId, change }) =>
    (change === "unarchived"
      ? reopenForUnarchivedThread(threadId)
      : withdrawThread(threadId, change)
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning("following a thread's archive state failed", {
          threadId,
          change,
          error: error.message,
        }),
      ),
    ),
  );

  const start: DecisionQueue["Service"]["start"] = Effect.fn("DecisionQueue.start")(function* () {
    yield* forkParked(threadWatcher);
    yield* forkParked(sweepClosedThreads.pipe(Effect.andThen(expiryLoop)));
    yield* forkParked(deliveryLoop);
  });

  return {
    submit,
    answer,
    withdraw,
    withdrawThread,
    list,
    subscribe,
    expireDue,
    deliverPending,
    start,
  } satisfies DecisionQueue["Service"];
});

export const layer = Layer.effect(DecisionQueue, make);

const optionLabel = (decision: Decision, optionId: string | null) => {
  const option = decision.options.find((candidate) => candidate.id === optionId);
  return option === undefined ? null : `${option.label} (option \`${option.id}\`)`;
};

/** What the asking thread reads when its decision is answered, expires, or went with its thread. */
export function decisionMessageText(decision: Decision): string {
  const resolution = decision.resolution;
  if (resolution?.by === "thread") {
    return [
      `[iglo.code decision queue] Decision ${decision.id} was withdrawn unanswered because this thread was archived.`,
      `Question: ${decision.question}`,
      "Submit it again if it still matters.",
    ].join("\n");
  }
  const header =
    resolution?.by === "deadline"
      ? `[iglo.code decision queue] Decision ${decision.id} reached its deadline without an answer, so its default applies.`
      : `[iglo.code decision queue] The user answered decision ${decision.id}.`;
  const chosen = optionLabel(decision, resolution?.optionId ?? null);
  const lines = [header, `Question: ${decision.question}`];
  if (chosen !== null) {
    lines.push(
      resolution?.by === "deadline" ? `Default applied: ${chosen}` : `Chosen option: ${chosen}`,
    );
  }
  if (resolution?.text) lines.push(`Answer: ${resolution.text}`);
  lines.push("Continue your work with this decision.");
  return lines.join("\n");
}

const CLOSURE_STREAM_RETRY = Schedule.spaced(Duration.seconds(30));

/** Delivers through the thread's normal send path: it steers a running turn or starts one. */
export const layerThreads = Layer.effect(
  DecisionThreads,
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const failed = (threadId: ThreadId, cause: unknown) =>
      new DecisionQueueError({
        code: "storage",
        message: `Could not reach thread ${threadId}: ${cause instanceof Error ? cause.message : String(cause)}`,
      });
    const closedState = Effect.fn("DecisionThreads.closedState")(
      function* (threadId: ThreadId) {
        const shell = yield* threads.getThreadShell(threadId);
        if (shell === null || shell.deletedAt !== null) return "deleted" as const;
        return shell.archivedAt === null ? null : ("archived" as const);
      },
      (effect, threadId) => effect.pipe(Effect.mapError((cause) => failed(threadId, cause))),
    );
    return {
      closedState,
      deliver: Effect.fn("DecisionThreads.deliver")(
        function* (decision: Decision) {
          const closed = yield* closedState(decision.threadId);
          // A closed thread has nobody to tell; the row records why it was not sent.
          if (closed !== null) return `thread_${closed}` as const;
          return yield* threads
            .sendToThread({
              projectId: decision.projectId,
              commandId: CommandId.make(`server:decision:${decision.id}`),
              threadId: decision.threadId,
              messageId: MessageId.make(`message:decision:${decision.id}`),
              text: decisionMessageText(decision),
              attachments: [],
              mode: "auto",
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.as("delivered" as const),
              // These do not pass with time, so retrying them would only spin.
              Effect.catchTags({
                ThreadManagementThreadArchivedError: () =>
                  Effect.succeed("thread_archived" as const),
                ThreadManagementThreadNotFoundError: () =>
                  Effect.succeed("thread_deleted" as const),
                ThreadManagementProviderInstanceDisabledError: () =>
                  Effect.succeed("provider_disabled" as const),
              }),
            );
        },
        (effect, decision) =>
          effect.pipe(Effect.mapError((cause) => failed(decision.threadId, cause))),
      ),
      changes: threads.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "thread.archived" ||
            event.type === "thread.unarchived" ||
            event.type === "thread.deleted",
        ),
        Stream.map((event) => ({
          threadId: event.threadId,
          change:
            event.type === "thread.archived"
              ? ("archived" as const)
              : event.type === "thread.unarchived"
                ? ("unarchived" as const)
                : ("deleted" as const),
        })),
        Stream.retry(CLOSURE_STREAM_RETRY),
        Stream.catchCause((cause) =>
          Stream.fromEffect(Effect.logWarning("watching thread closures failed", { cause })).pipe(
            Stream.drain,
          ),
        ),
      ),
    };
  }),
);
