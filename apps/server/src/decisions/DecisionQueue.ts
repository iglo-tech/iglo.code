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
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";

/** Resolved decisions a snapshot keeps after the open ones, newest first. */
const RESOLVED_HISTORY = 30;
const MAX_QUESTION_LENGTH = 2_000;
const MAX_CONTEXT_LENGTH = 4_000;
const EXPIRY_RETRY_MS = 30_000;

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

export interface DecisionAnswerRequest {
  readonly decisionId: DecisionId;
  readonly optionId?: string | undefined;
  readonly text?: string | undefined;
  readonly by: { readonly kind: "user" } | { readonly kind: "agent"; readonly threadId: ThreadId };
}

export interface DecisionListFilter {
  readonly threadId?: ThreadId | undefined;
  readonly status?: "open" | "resolved" | "all" | undefined;
}

/** Hands a resolved decision to the thread that asked it. */
export class DecisionDelivery extends Context.Service<
  DecisionDelivery,
  { readonly deliver: (decision: Decision) => Effect.Effect<void, DecisionQueueError> }
>()("t3/decisions/DecisionQueue/DecisionDelivery") {}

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
    readonly list: (
      filter?: DecisionListFilter,
    ) => Effect.Effect<DecisionQueueSnapshot, DecisionQueueError>;
    readonly subscribe: Stream.Stream<DecisionQueueSnapshot, DecisionQueueError>;
    /** Resolves every open decision past its deadline as its default. */
    readonly expireDue: Effect.Effect<ReadonlyArray<Decision>, DecisionQueueError>;
    /** Delivers answers and expiries a crash or a failed send left undelivered. */
    readonly deliverPending: Effect.Effect<void, DecisionQueueError>;
    /** Expires decisions at their deadlines, from the stored deadlines, until the scope closes. */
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
  readonly resolved_by_thread_id: string | null;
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

const toDecision = (row: DecisionRow): Decision => {
  const resolution: DecisionResolution | null =
    row.resolved_by === null || row.resolved_at_ms === null
      ? null
      : {
          by: row.resolved_by as DecisionResolution["by"],
          ...(row.resolved_by_thread_id === null
            ? {}
            : { byThreadId: row.resolved_by_thread_id as ThreadId }),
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
 * The table is created here, not by a migration: a fork-only migration shifts every later
 * upstream migration id and complicates `iglo.code import`. Schema changes stay additive.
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
      resolved_by_thread_id TEXT,
      answer_option_id TEXT,
      answer_text TEXT,
      resolved_at_ms INTEGER,
      delivered_at_ms INTEGER
    )
  `;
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
  const delivery = yield* DecisionDelivery;
  // Snapshots re-read the table; subscribers only need the newest change signal.
  const changes = yield* PubSub.sliding<void>(1);
  // Wakes the expiry loop when a new deadline may be earlier than the one it sleeps toward.
  const deadlinesChanged = yield* Queue.sliding<void>(1);
  const notify = Effect.all([
    PubSub.publish(changes, undefined),
    Queue.offer(deadlinesChanged, undefined),
  ]).pipe(Effect.asVoid);

  const readLimit = settings.getSettings.pipe(
    Effect.map((current) => current.decisionQueueLimit),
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

  const markDelivered = Effect.fn("DecisionQueue.markDelivered")(function* (
    decisionId: DecisionId,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
      UPDATE fork_decisions SET delivered_at_ms = ${now} WHERE decision_id = ${decisionId}
    `.pipe(Effect.mapError(storageError));
  });

  // A failed send stays undelivered; startup and the next expiry pass retry it.
  const deliver = (decision: Decision) =>
    delivery.deliver(decision).pipe(
      Effect.andThen(markDelivered(decision.id)),
      Effect.catch((error) =>
        Effect.logWarning("delivering a decision to its thread failed", {
          decisionId: decision.id,
          threadId: decision.threadId,
          error: error.message,
        }),
      ),
    );

  const submit = Effect.fn("DecisionQueue.submit")(function* (input: DecisionSubmitInput) {
    const { question, context } = yield* validateSubmit(input);
    const limit = yield* readLimit;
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
    yield* PubSub.publish(changes, undefined);
    const expired = rows.map(toDecision);
    yield* Effect.forEach(expired, deliver, { discard: true });
    return expired;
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
    if (input.by.kind === "agent" && input.by.threadId === decision.threadId) {
      return yield* invalid(
        "A thread cannot answer its own decision. Withdraw it instead.",
        input.decisionId,
      );
    }
    const now = yield* Clock.currentTimeMillis;
    const byThreadId = input.by.kind === "agent" ? input.by.threadId : null;
    // A deadline that already passed wins over a late answer, as the expiry loop would.
    const rows = yield* sql<DecisionRow>`
      UPDATE fork_decisions
      SET status = 'answered', resolved_by = ${input.by.kind}, resolved_by_thread_id = ${byThreadId},
        answer_option_id = ${optionId}, answer_text = ${text}, resolved_at_ms = ${now}
      WHERE decision_id = ${input.decisionId} AND status = 'open' AND deadline_at_ms > ${now}
      RETURNING *
    `.pipe(Effect.mapError(storageError));
    const row = rows[0];
    if (row === undefined) {
      yield* expireDue;
      return yield* notOpen(input.decisionId);
    }
    yield* notify;
    const answered = toDecision(row);
    yield* deliver(answered);
    return answered;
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

  const list = Effect.fn("DecisionQueue.list")(function* (filter?: DecisionListFilter) {
    const limit = yield* readLimit;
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
      decisions: [...open, ...resolved].map(toDecision),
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

  const deliverPending = Effect.gen(function* () {
    const rows = yield* sql<DecisionRow>`
      SELECT * FROM fork_decisions
      WHERE status IN ('answered', 'expired') AND delivered_at_ms IS NULL
      ORDER BY resolved_at_ms
    `.pipe(Effect.mapError(storageError));
    yield* Effect.forEach(rows.map(toDecision), deliver, { discard: true });
  }).pipe(Effect.withSpan("DecisionQueue.deliverPending"));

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
    yield* deliverPending.pipe(
      Effect.catch((error) =>
        Effect.logWarning("delivering pending decisions failed", { error: error.message }),
      ),
    );
    while (true) {
      const next = yield* expiryPass;
      const now = yield* Clock.currentTimeMillis;
      const wake = Queue.take(deadlinesChanged);
      yield* next === null
        ? wake
        : Effect.raceFirst(wake, Effect.sleep(Duration.millis(Math.max(0, next - now))));
    }
  });

  const start: DecisionQueue["Service"]["start"] = Effect.fn("DecisionQueue.start")(function* () {
    yield* forkParked(expiryLoop);
  });

  return {
    submit,
    answer,
    withdraw,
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

/** What the asking thread reads when its decision is answered or expires. */
export function decisionMessageText(decision: Decision): string {
  const resolution = decision.resolution;
  const header =
    resolution?.by === "deadline"
      ? `[iglo.code decision queue] Decision ${decision.id} reached its deadline without an answer, so its default applies.`
      : resolution?.by === "agent"
        ? `[iglo.code decision queue] The agent in thread ${JSON.stringify(resolution.byThreadId ?? "")} answered decision ${decision.id} for the user.`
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

/** Delivers through the thread's normal send path: it steers a running turn or starts one. */
export const layerThreadDelivery = Layer.effect(
  DecisionDelivery,
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const failed = (decision: Decision, cause: unknown) =>
      new DecisionQueueError({
        code: "storage",
        message: `Could not send decision ${decision.id} to thread ${decision.threadId}: ${cause instanceof Error ? cause.message : String(cause)}`,
        decisionId: decision.id,
      });
    return {
      deliver: Effect.fn("DecisionDelivery.deliver")(
        function* (decision: Decision) {
          const shell = yield* threads.getThreadShell(decision.threadId);
          // A deleted thread has nobody to tell.
          if (shell === null || shell.deletedAt !== null) return;
          yield* threads.sendToThread({
            projectId: decision.projectId,
            commandId: CommandId.make(`server:decision:${decision.id}`),
            threadId: decision.threadId,
            messageId: MessageId.make(`message:decision:${decision.id}`),
            text: decisionMessageText(decision),
            attachments: [],
            mode: "auto",
            createdBy: "agent",
            creationSource: "server",
          });
        },
        (effect, decision) => effect.pipe(Effect.mapError((cause) => failed(decision, cause))),
      ),
    };
  }),
);
