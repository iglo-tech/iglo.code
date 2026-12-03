import { assert, describe, it } from "@effect/vitest";
import {
  type Decision,
  DecisionQueueError,
  type DecisionQueueSnapshot,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type DecisionId,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DecisionQueue from "./DecisionQueue.ts";

const asker = ThreadId.make("thread-asker");
const other = ThreadId.make("thread-other");
const projectId = ProjectId.make("project-1");

const submission = (
  overrides: Partial<DecisionQueue.DecisionSubmitInput> = {},
): DecisionQueue.DecisionSubmitInput => ({
  threadId: asker,
  projectId,
  question: "Ship the migration today or after the release?",
  options: [
    { id: "today", label: "Ship today" },
    { id: "later", label: "After the release", detail: "Safer, one more day" },
  ],
  recommendedOptionId: "today",
  defaultOptionId: "later",
  deadlineMinutes: 30,
  ...overrides,
});

/**
 * Records deliveries. `failSends` makes that many next sends fail as a broken send would; `closed`
 * marks a thread archived or deleted, and `close`/`unarchive` also announce it as thread events
 * would. Reading the state of a thread in `unreadable` fails. `duringSend` runs once inside the next
 * send, after it has read the thread's state.
 */
const makeThreads = Effect.gen(function* () {
  const delivered = yield* Queue.unbounded<Decision>();
  const failSends = yield* Ref.make(0);
  const closed = yield* Ref.make(new Map<ThreadId, DecisionQueue.ThreadClosure>());
  const unreadable = yield* Ref.make(new Set<ThreadId>());
  const duringSend = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  const changes = yield* PubSub.unbounded<{
    readonly threadId: ThreadId;
    readonly change: DecisionQueue.ThreadChange;
  }>();
  const closedState = (threadId: ThreadId) =>
    Effect.gen(function* () {
      if ((yield* Ref.get(unreadable)).has(threadId)) {
        return yield* new DecisionQueueError({ code: "storage", message: "read failed" });
      }
      return (yield* Ref.get(closed)).get(threadId) ?? null;
    });
  const layer = Layer.succeed(DecisionQueue.DecisionThreads, {
    closedState,
    changes: Stream.fromPubSub(changes),
    deliver: (decision) =>
      Effect.gen(function* () {
        if ((yield* Ref.getAndUpdate(failSends, (n) => Math.max(0, n - 1))) > 0) {
          return yield* new DecisionQueueError({ code: "storage", message: "send failed" });
        }
        const state = yield* closedState(decision.threadId);
        yield* Effect.flatten(Ref.getAndSet(duringSend, Effect.void));
        if (state !== null) return `thread_${state}` as const;
        yield* Queue.offer(delivered, decision);
        return "delivered" as const;
      }),
  });
  const close = (threadId: ThreadId, state: DecisionQueue.ThreadClosure) =>
    Ref.update(closed, (map) => new Map(map).set(threadId, state)).pipe(
      Effect.andThen(PubSub.publish(changes, { threadId, change: state })),
    );
  const unarchive = (threadId: ThreadId) =>
    Ref.update(closed, (map) => {
      const next = new Map(map);
      next.delete(threadId);
      return next;
    }).pipe(Effect.andThen(PubSub.publish(changes, { threadId, change: "unarchived" as const })));
  return { delivered, failSends, closed, unreadable, duringSend, close, unarchive, layer };
});

type Threads = Effect.Success<typeof makeThreads>;

const withQueue = <A, E>(
  settings: { readonly limit: number; readonly enabled?: boolean },
  use: (
    queue: DecisionQueue.DecisionQueue["Service"],
    threads: Threads,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const threads = yield* makeThreads;
    const queue = yield* DecisionQueue.make.pipe(
      Effect.provide(
        Layer.merge(
          threads.layer,
          ServerSettings.layerTest({
            decisionQueueLimit: settings.limit,
            decisionQueueEnabled: settings.enabled ?? true,
          }),
        ),
      ),
    );
    return yield* use(queue, threads);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

const openIds = (queue: DecisionQueue.DecisionQueue["Service"]) =>
  queue
    .list({ status: "open" })
    .pipe(Effect.map((snapshot) => snapshot.decisions.map((decision) => decision.id)));

/** The first snapshot that matches, from the live stream the Inbox reads. */
const awaitSnapshot = (
  queue: DecisionQueue.DecisionQueue["Service"],
  matches: (snapshot: DecisionQueueSnapshot) => boolean,
) =>
  queue.subscribe.pipe(
    Stream.filter(matches),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
    Effect.forkScoped,
  );

const opened = (result: DecisionQueue.DecisionSubmitResult) =>
  result.status === "open"
    ? Effect.succeed(result.decision)
    : Effect.die("expected an open decision");

describe("DecisionQueue", () => {
  it.effect("rejects a submission once the open limit is reached, with the count and limit", () =>
    withQueue({ limit: 2 }, (queue) =>
      Effect.gen(function* () {
        const first = yield* queue.submit(submission());
        const second = yield* queue.submit(submission({ threadId: other }));
        assert.strictEqual(first.status, "open");
        assert.strictEqual(second.status, "open");
        const third = yield* queue.submit(submission());
        assert.deepStrictEqual(third, {
          status: "rejected",
          reason: "queue_full",
          openCount: 2,
          limit: 2,
        });
        assert.strictEqual((yield* openIds(queue)).length, 2);
      }),
    ),
  );

  it.effect("never opens more than the limit when submissions race", () =>
    withQueue({ limit: 3 }, (queue) =>
      Effect.gen(function* () {
        const results = yield* Effect.all(
          Array.from({ length: 12 }, () => queue.submit(submission())),
          { concurrency: "unbounded" },
        );
        assert.strictEqual(results.filter((result) => result.status === "open").length, 3);
        assert.strictEqual(results.filter((result) => result.status === "rejected").length, 9);
        const snapshot = yield* queue.list();
        assert.strictEqual(snapshot.openCount, 3);
        assert.strictEqual(snapshot.limit, 3);
      }),
    ),
  );

  it.effect("refuses submissions while the queue is turned off", () =>
    withQueue({ limit: 5, enabled: false }, (queue) =>
      Effect.gen(function* () {
        const error = yield* queue.submit(submission()).pipe(Effect.flip);
        assert.strictEqual(error.code, "disabled");
        assert.strictEqual((yield* queue.list()).openCount, 0);
      }),
    ),
  );

  it.effect("delivers the user's answer to the asking thread and frees its slot", () =>
    withQueue({ limit: 1 }, (queue, threads) =>
      Effect.gen(function* () {
        yield* queue.start();
        const decision = yield* opened(yield* queue.submit(submission()));
        const answered = yield* queue.answer({
          decisionId: decision.id,
          optionId: "today",
          text: "Tell the team first.",
        });
        assert.strictEqual(answered.status, "answered");
        assert.deepInclude(answered.resolution, {
          by: "user",
          optionId: "today",
          text: "Tell the team first.",
        });
        const sent = yield* Queue.take(threads.delivered);
        assert.strictEqual(sent.id, decision.id);
        assert.strictEqual(sent.threadId, asker);

        const again = yield* queue
          .answer({ decisionId: decision.id, optionId: "later" })
          .pipe(Effect.flip);
        assert.strictEqual(again.code, "not_open");
        assert.strictEqual((yield* queue.submit(submission())).status, "open");
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("rejects an answer that names no option of the decision, or says nothing", () =>
    withQueue({ limit: 5 }, (queue) =>
      Effect.gen(function* () {
        const decision = yield* opened(yield* queue.submit(submission()));
        const unknown = yield* queue
          .answer({ decisionId: decision.id, optionId: "never" })
          .pipe(Effect.flip);
        assert.strictEqual(unknown.code, "invalid_request");
        const empty = yield* queue
          .answer({ decisionId: decision.id, text: "  " })
          .pipe(Effect.flip);
        assert.strictEqual(empty.code, "invalid_request");
      }),
    ),
  );

  it.effect("rejects submissions whose recommendation or default is not an option", () =>
    withQueue({ limit: 5 }, (queue) =>
      Effect.gen(function* () {
        const error = yield* queue
          .submit(submission({ defaultOptionId: "missing" }))
          .pipe(Effect.flip);
        assert.strictEqual(error.code, "invalid_request");
        const single = yield* queue
          .submit(submission({ options: [{ id: "only", label: "Only" }] }))
          .pipe(Effect.flip);
        assert.strictEqual(single.code, "invalid_request");
      }),
    ),
  );

  it.effect("lets only the asking thread withdraw, and does not deliver a withdrawal", () =>
    withQueue({ limit: 1 }, (queue, threads) =>
      Effect.gen(function* () {
        yield* queue.start();
        const decision = yield* opened(yield* queue.submit(submission()));
        const foreign = yield* queue
          .withdraw({ decisionId: decision.id, threadId: other })
          .pipe(Effect.flip);
        assert.strictEqual(foreign.code, "not_found");
        const withdrawn = yield* queue.withdraw({ decisionId: decision.id, threadId: asker });
        assert.strictEqual(withdrawn.status, "withdrawn");
        assert.strictEqual(yield* queue.deliverPending, 0);
        assert.strictEqual(yield* Queue.size(threads.delivered), 0);
        const snapshot = yield* queue.list();
        assert.strictEqual(snapshot.openCount, 0);
        assert.strictEqual(snapshot.decisions[0]?.status, "withdrawn");
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("applies the default at the deadline and tells the asking thread", () =>
    withQueue({ limit: 5 }, (queue, threads) =>
      Effect.gen(function* () {
        yield* queue.start();
        const decision = yield* opened(yield* queue.submit(submission({ deadlineMinutes: 10 })));
        yield* TestClock.adjust(Duration.minutes(9));
        assert.strictEqual(yield* Queue.size(threads.delivered), 0);
        yield* TestClock.adjust(Duration.minutes(1));
        const expired = yield* Queue.take(threads.delivered);
        assert.strictEqual(expired.id, decision.id);
        assert.strictEqual(expired.status, "expired");
        assert.deepInclude(expired.resolution, { by: "deadline", optionId: "later" });
        const late = yield* queue
          .answer({ decisionId: expired.id, optionId: "today" })
          .pipe(Effect.flip);
        assert.strictEqual(late.code, "not_open");
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("retries a failed delivery with backoff, without waiting for a restart", () =>
    withQueue({ limit: 5 }, (queue, threads) =>
      Effect.gen(function* () {
        yield* queue.start();
        const decision = yield* opened(yield* queue.submit(submission()));
        yield* Ref.set(threads.failSends, 1);
        yield* queue.answer({ decisionId: decision.id, optionId: "today" });
        // The worker runs the failed send before the clock moves.
        yield* Effect.yieldNow;
        assert.strictEqual(yield* Queue.size(threads.delivered), 0);
        yield* TestClock.adjust(Duration.seconds(2));
        const sent = yield* Queue.take(threads.delivered);
        assert.strictEqual(sent.id, decision.id);
        assert.strictEqual(yield* queue.deliverPending, 0);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("records an answer for an archived thread as not sent, without retrying it", () =>
    withQueue({ limit: 5 }, (queue, threads) =>
      Effect.gen(function* () {
        const decision = yield* opened(yield* queue.submit(submission()));
        yield* queue.answer({ decisionId: decision.id, optionId: "today" });
        yield* Ref.update(threads.closed, (map) => new Map(map).set(asker, "archived"));
        assert.strictEqual(yield* queue.deliverPending, 0);
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{
          readonly delivered_at_ms: number | null;
          readonly delivery_note: string | null;
        }>`SELECT delivered_at_ms, delivery_note FROM fork_decisions WHERE decision_id = ${decision.id}`;
        assert.strictEqual(rows[0]?.delivery_note, "thread_archived");
        assert.notStrictEqual(rows[0]?.delivered_at_ms, null);
        assert.strictEqual(yield* Queue.size(threads.delivered), 0);
      }),
    ),
  );

  it.effect("gives up on a send that keeps failing, with a note, instead of retrying forever", () =>
    withQueue({ limit: 5 }, (queue, threads) =>
      Effect.gen(function* () {
        const decision = yield* opened(yield* queue.submit(submission()));
        yield* queue.answer({ decisionId: decision.id, optionId: "today" });
        yield* Ref.set(threads.failSends, 1_000);
        for (let attempt = 1; attempt < 20; attempt++) {
          assert.strictEqual(yield* queue.deliverPending, 1);
        }
        assert.strictEqual(yield* queue.deliverPending, 0);
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{
          readonly delivery_note: string | null;
        }>`SELECT delivery_note FROM fork_decisions WHERE decision_id = ${decision.id}`;
        assert.strictEqual(rows[0]?.delivery_note, "gave_up");
        assert.strictEqual(yield* queue.deliverPending, 0);
      }),
    ),
  );

  it.effect("tells an unarchived thread what happened to its decisions while it was archived", () =>
    withQueue({ limit: 5 }, (queue, threads) =>
      Effect.gen(function* () {
        const withdrawnWithThread = yield* opened(yield* queue.submit(submission()));
        const answered = yield* opened(yield* queue.submit(submission()));
        yield* queue.answer({ decisionId: answered.id, optionId: "today" });
        yield* Ref.update(threads.closed, (map) => new Map(map).set(asker, "archived"));
        assert.strictEqual(yield* queue.deliverPending, 0);
        const swept = yield* awaitSnapshot(queue, (snapshot) => snapshot.openCount === 0);
        yield* queue.start();
        yield* Fiber.join(swept);
        assert.strictEqual(yield* Queue.size(threads.delivered), 0);

        yield* threads.unarchive(asker);
        const first = yield* Queue.take(threads.delivered);
        const second = yield* Queue.take(threads.delivered);
        const byId = new Map([first, second].map((sent) => [sent.id, sent]));
        assert.strictEqual(byId.get(answered.id)?.status, "answered");
        const withdrawn = byId.get(withdrawnWithThread.id)!;
        assert.deepInclude(withdrawn.resolution, { by: "thread" });
        assert.strictEqual(
          DecisionQueue.decisionMessageText(withdrawn).split("\n")[0],
          `[iglo.code decision queue] Decision ${withdrawn.id} was withdrawn unanswered because this thread was archived.`,
        );
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("still delivers when the thread is unarchived while a send records it archived", () =>
    withQueue({ limit: 5 }, (queue, threads) =>
      Effect.gen(function* () {
        const decision = yield* opened(yield* queue.submit(submission()));
        yield* queue.answer({ decisionId: decision.id, optionId: "today" });
        yield* Ref.update(threads.closed, (map) => new Map(map).set(asker, "archived"));
        // The unarchive event is handled before the send writes its result, so it reopens nothing.
        yield* Ref.set(
          threads.duringSend,
          Ref.update(threads.closed, (map) => {
            const next = new Map(map);
            next.delete(asker);
            return next;
          }),
        );
        assert.strictEqual(yield* queue.deliverPending, 0);
        assert.strictEqual(yield* queue.deliverPending, 0);
        assert.strictEqual((yield* Queue.take(threads.delivered)).id, decision.id);
      }),
    ),
  );

  it.effect("on start, sends what a thread missed when it was unarchived just before a crash", () =>
    withQueue({ limit: 5 }, (queue, threads) =>
      Effect.gen(function* () {
        const decision = yield* opened(yield* queue.submit(submission()));
        yield* queue.answer({ decisionId: decision.id, optionId: "today" });
        yield* Ref.update(threads.closed, (map) => new Map(map).set(asker, "archived"));
        assert.strictEqual(yield* queue.deliverPending, 0);
        yield* Ref.set(threads.closed, new Map());
        yield* queue.start();
        assert.strictEqual((yield* Queue.take(threads.delivered)).id, decision.id);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("keeps sweeping closed threads when one thread cannot be read", () =>
    withQueue({ limit: 5 }, (queue, threads) =>
      Effect.gen(function* () {
        yield* opened(yield* queue.submit(submission()));
        yield* opened(yield* queue.submit(submission({ threadId: other })));
        yield* Ref.update(threads.unreadable, (set) => new Set(set).add(asker));
        yield* Ref.update(threads.closed, (map) => new Map(map).set(other, "deleted"));
        const swept = yield* awaitSnapshot(queue, (snapshot) => snapshot.openCount === 1);
        yield* queue.start();
        const snapshot = yield* Fiber.join(swept);
        assert.deepStrictEqual(
          snapshot.decisions.filter((entry) => entry.status === "open").map((d) => d.threadId),
          [asker],
        );
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("frees the slots of a thread that is archived or deleted, with a note", () =>
    withQueue({ limit: 1 }, (queue, threads) =>
      Effect.gen(function* () {
        yield* queue.start();
        yield* opened(yield* queue.submit(submission()));
        const freed = yield* awaitSnapshot(queue, (snapshot) => snapshot.openCount === 0);
        yield* threads.close(asker, "archived");
        const snapshot = yield* Fiber.join(freed);
        assert.deepInclude(snapshot.decisions[0]?.resolution, {
          by: "thread",
          text: "Withdrawn because its thread was archived.",
        });
        assert.strictEqual((yield* queue.submit(submission({ threadId: other }))).status, "open");
        assert.strictEqual(yield* queue.deliverPending, 0);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("frees slots of threads closed while the server was down when it starts", () =>
    withQueue({ limit: 2 }, (queue, threads) =>
      Effect.gen(function* () {
        yield* opened(yield* queue.submit(submission()));
        yield* opened(yield* queue.submit(submission({ threadId: other })));
        yield* Ref.update(threads.closed, (map) => new Map(map).set(asker, "deleted"));
        const swept = yield* awaitSnapshot(queue, (snapshot) => snapshot.openCount === 1);
        yield* queue.start();
        const snapshot = yield* Fiber.join(swept);
        assert.deepStrictEqual(
          snapshot.decisions.filter((entry) => entry.status === "open").map((d) => d.threadId),
          [other],
        );
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("clips long text in history entries but keeps open decisions whole", () =>
    withQueue({ limit: 5 }, (queue) =>
      Effect.gen(function* () {
        const context = "c".repeat(1_000);
        const answered = yield* opened(yield* queue.submit(submission({ context })));
        const open = yield* opened(yield* queue.submit(submission({ context })));
        yield* queue.answer({ decisionId: answered.id, text: "a".repeat(2_000) });
        const snapshot = yield* queue.list();
        const openEntry = snapshot.decisions.find((entry) => entry.id === open.id);
        const historyEntry = snapshot.decisions.find((entry) => entry.id === answered.id);
        assert.strictEqual(openEntry?.context?.length, 1_000);
        assert.strictEqual(historyEntry?.context?.length, 280);
        assert.strictEqual(historyEntry?.resolution?.text?.length, 500);
      }),
    ),
  );

  it.effect("expires from stored deadlines after a restart and resends failed deliveries", () =>
    Effect.gen(function* () {
      const threads = yield* makeThreads;
      const settings = ServerSettings.layerTest({ decisionQueueLimit: 5 });
      const boot = DecisionQueue.make.pipe(Effect.provide(Layer.merge(threads.layer, settings)));

      let expiringId: DecisionId | undefined;
      let answeredId: DecisionId | undefined;
      // The first server instance stops before its retry and before any deadline.
      yield* Effect.gen(function* () {
        const first = yield* boot;
        yield* first.start();
        expiringId = (yield* opened(yield* first.submit(submission({ deadlineMinutes: 5 })))).id;
        answeredId = (yield* opened(yield* first.submit(submission({ deadlineMinutes: 60 })))).id;
        yield* Ref.set(threads.failSends, 1);
        yield* first.answer({ decisionId: answeredId, optionId: "today" });
        yield* Effect.yieldNow;
      }).pipe(Effect.scoped);
      assert.strictEqual(yield* Queue.size(threads.delivered), 0);

      yield* TestClock.adjust(Duration.minutes(6));
      yield* Effect.gen(function* () {
        const second = yield* boot;
        yield* second.start();
        const first = yield* Queue.take(threads.delivered);
        const next = yield* Queue.take(threads.delivered);
        assert.deepStrictEqual(
          [first.id, next.id].toSorted(),
          [expiringId!, answeredId!].toSorted(),
        );
        assert.strictEqual(next.status === "expired" ? next.id : first.id, expiringId);
      }).pipe(Effect.scoped);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("adds the delivery attempt count to a table from an earlier build", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TABLE fork_decisions (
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
          delivery_note TEXT
        )
      `;
      const threads = yield* makeThreads;
      const queue = yield* DecisionQueue.make.pipe(
        Effect.provide(
          Layer.merge(threads.layer, ServerSettings.layerTest({ decisionQueueLimit: 5 })),
        ),
      );
      const decision = yield* opened(yield* queue.submit(submission()));
      yield* queue.answer({ decisionId: decision.id, optionId: "today" });
      yield* Ref.set(threads.failSends, 1);
      assert.strictEqual(yield* queue.deliverPending, 1);
      const rows = yield* sql<{ readonly delivery_attempts: number }>`
        SELECT delivery_attempts FROM fork_decisions WHERE decision_id = ${decision.id}
      `;
      assert.strictEqual(rows[0]?.delivery_attempts, 1);
      assert.strictEqual(yield* queue.deliverPending, 0);
      assert.strictEqual((yield* Queue.take(threads.delivered)).id, decision.id);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it("writes the answer, or the applied default, as a message the agent can act on", () => {
    const base: Decision = {
      id: "dec_1" as DecisionId,
      threadId: asker,
      projectId,
      question: "Which database?",
      context: null,
      options: [
        { id: "pg", label: "Postgres" },
        { id: "sqlite", label: "SQLite" },
      ],
      recommendedOptionId: "pg",
      defaultOptionId: "sqlite",
      createdAt: "2026-12-03T10:00:00.000Z",
      deadlineAt: "2026-12-03T11:00:00.000Z",
      status: "answered",
      resolution: {
        by: "user",
        optionId: "pg",
        text: "Use the managed one.",
        at: "2026-12-03T10:30:00.000Z",
      },
    };
    assert.strictEqual(
      DecisionQueue.decisionMessageText(base),
      [
        "[iglo.code decision queue] The user answered decision dec_1.",
        "Question: Which database?",
        "Chosen option: Postgres (option `pg`)",
        "Answer: Use the managed one.",
        "Continue your work with this decision.",
      ].join("\n"),
    );
    assert.strictEqual(
      DecisionQueue.decisionMessageText({
        ...base,
        status: "expired",
        resolution: { by: "deadline", optionId: "sqlite", text: null, at: base.deadlineAt },
      }),
      [
        "[iglo.code decision queue] Decision dec_1 reached its deadline without an answer, so its default applies.",
        "Question: Which database?",
        "Default applied: SQLite (option `sqlite`)",
        "Continue your work with this decision.",
      ].join("\n"),
    );
  });

  it.effect("sends through the thread's auto send path, and settles permanent failures", () =>
    Effect.gen(function* () {
      const sent = yield* Queue.unbounded<ThreadManagementService.ThreadManagementSendInput>();
      const archived = yield* Ref.make(false);
      const sendError = yield* Ref.make<
        | ThreadManagementService.ThreadManagementThreadArchivedError
        | ThreadManagementService.ThreadManagementThreadNotFoundError
        | ThreadManagementService.ThreadManagementProviderInstanceDisabledError
      >(new ThreadManagementService.ThreadManagementThreadArchivedError({ threadId: asker }));
      const decision: Decision = {
        id: "dec_2" as DecisionId,
        threadId: asker,
        projectId,
        question: "Proceed?",
        context: null,
        options: [
          { id: "yes", label: "Yes" },
          { id: "no", label: "No" },
        ],
        recommendedOptionId: "yes",
        defaultOptionId: "no",
        createdAt: "2026-12-03T10:00:00.000Z",
        deadlineAt: "2026-12-03T11:00:00.000Z",
        status: "answered",
        resolution: { by: "user", optionId: "yes", text: null, at: "2026-12-03T10:10:00.000Z" },
      };
      type Shell = Effect.Success<
        ReturnType<ThreadManagementService.ThreadManagementService["Service"]["getThreadShell"]>
      >;
      const threads = yield* DecisionQueue.DecisionThreads.pipe(
        Effect.provide(
          DecisionQueue.layerThreads.pipe(
            Layer.provide(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () =>
                  Ref.get(archived).pipe(
                    Effect.map(
                      (isArchived) =>
                        ({
                          deletedAt: null,
                          archivedAt: isArchived ? "2026-12-03T10:00:00.000Z" : null,
                        }) as unknown as Shell,
                    ),
                  ),
                // Fails after recording, as a send that races an archive does.
                sendToThread: (input) =>
                  Queue.offer(sent, input).pipe(
                    Effect.andThen(Ref.get(sendError)),
                    Effect.flatMap(Effect.fail),
                  ),
                streamDomainEvents: Stream.empty,
              }),
            ),
          ),
        ),
      );
      assert.strictEqual(yield* threads.deliver(decision), "thread_archived");
      const input = yield* Queue.take(sent);
      assert.deepInclude(input, {
        threadId: asker,
        projectId,
        mode: "auto",
        createdBy: "agent",
        creationSource: "server",
      });
      assert.strictEqual(input.messageId, "message:decision:dec_2");
      assert.strictEqual(input.text, DecisionQueue.decisionMessageText(decision));

      yield* Ref.set(archived, true);
      assert.strictEqual(yield* threads.deliver(decision), "thread_archived");
      assert.strictEqual(yield* threads.closedState(asker), "archived");
      assert.strictEqual(yield* Queue.size(sent), 0);

      yield* Ref.set(archived, false);
      yield* Ref.set(
        sendError,
        new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
          projectId,
          instanceId: ProviderInstanceId.make("codex"),
        }),
      );
      assert.strictEqual(yield* threads.deliver(decision), "provider_disabled");
      yield* Ref.set(
        sendError,
        new ThreadManagementService.ThreadManagementThreadNotFoundError({
          projectId,
          threadId: asker,
        }),
      );
      assert.strictEqual(yield* threads.deliver(decision), "thread_deleted");
    }),
  );
});
