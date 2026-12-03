import { assert, describe, it } from "@effect/vitest";
import {
  type Decision,
  DecisionQueueError,
  ProjectId,
  ThreadId,
  type DecisionId,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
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

/** Records deliveries; `failNext` makes the next one fail as a broken send would. */
const makeDelivery = Effect.gen(function* () {
  const delivered = yield* Queue.unbounded<Decision>();
  const failNext = yield* Ref.make(false);
  const layer = Layer.succeed(DecisionQueue.DecisionDelivery, {
    deliver: (decision) =>
      Ref.getAndSet(failNext, false).pipe(
        Effect.flatMap((fail) =>
          fail
            ? Effect.fail(new DecisionQueueError({ code: "storage", message: "send failed" }))
            : Queue.offer(delivered, decision).pipe(Effect.asVoid),
        ),
      ),
  });
  return { delivered, failNext, layer };
});

const withQueue = <A, E>(
  limit: number,
  use: (
    queue: DecisionQueue.DecisionQueue["Service"],
    delivery: Effect.Success<typeof makeDelivery>,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const delivery = yield* makeDelivery;
    const queue = yield* DecisionQueue.make.pipe(
      Effect.provide(
        Layer.merge(delivery.layer, ServerSettings.layerTest({ decisionQueueLimit: limit })),
      ),
    );
    return yield* use(queue, delivery);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

const openIds = (queue: DecisionQueue.DecisionQueue["Service"]) =>
  queue
    .list({ status: "open" })
    .pipe(Effect.map((snapshot) => snapshot.decisions.map((decision) => decision.id)));

describe("DecisionQueue", () => {
  it.effect("rejects a submission once the open limit is reached, with the count and limit", () =>
    withQueue(2, (queue) =>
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
    withQueue(3, (queue) =>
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

  it.effect("delivers the user's answer to the asking thread and frees its slot", () =>
    withQueue(1, (queue, delivery) =>
      Effect.gen(function* () {
        const submitted = yield* queue.submit(submission());
        assert.strictEqual(submitted.status, "open");
        if (submitted.status !== "open") return;
        const id = submitted.decision.id;
        const answered = yield* queue.answer({
          decisionId: id,
          optionId: "today",
          text: "Tell the team first.",
          by: { kind: "user" },
        });
        assert.strictEqual(answered.status, "answered");
        assert.deepInclude(answered.resolution, {
          by: "user",
          optionId: "today",
          text: "Tell the team first.",
        });
        const sent = yield* Queue.take(delivery.delivered);
        assert.strictEqual(sent.id, id);
        assert.strictEqual(sent.threadId, asker);

        const again = yield* queue
          .answer({ decisionId: id, optionId: "later", by: { kind: "user" } })
          .pipe(Effect.flip);
        assert.strictEqual(again.code, "not_open");
        assert.strictEqual((yield* queue.submit(submission())).status, "open");
      }),
    ),
  );

  it.effect("rejects an answer that names no option of the decision, and a self-answer", () =>
    withQueue(5, (queue) =>
      Effect.gen(function* () {
        const submitted = yield* queue.submit(submission());
        if (submitted.status !== "open") return assert.fail("expected an open decision");
        const id = submitted.decision.id;
        const unknown = yield* queue
          .answer({ decisionId: id, optionId: "never", by: { kind: "user" } })
          .pipe(Effect.flip);
        assert.strictEqual(unknown.code, "invalid_request");
        const empty = yield* queue
          .answer({ decisionId: id, text: "  ", by: { kind: "user" } })
          .pipe(Effect.flip);
        assert.strictEqual(empty.code, "invalid_request");
        const self = yield* queue
          .answer({ decisionId: id, optionId: "today", by: { kind: "agent", threadId: asker } })
          .pipe(Effect.flip);
        assert.strictEqual(self.code, "invalid_request");
        const byAgent = yield* queue.answer({
          decisionId: id,
          optionId: "today",
          by: { kind: "agent", threadId: other },
        });
        assert.deepInclude(byAgent.resolution, { by: "agent", byThreadId: other });
      }),
    ),
  );

  it.effect("rejects submissions whose recommendation or default is not an option", () =>
    withQueue(5, (queue) =>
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
    withQueue(1, (queue, delivery) =>
      Effect.gen(function* () {
        const submitted = yield* queue.submit(submission());
        if (submitted.status !== "open") return assert.fail("expected an open decision");
        const id = submitted.decision.id;
        const foreign = yield* queue
          .withdraw({ decisionId: id, threadId: other })
          .pipe(Effect.flip);
        assert.strictEqual(foreign.code, "not_found");
        const withdrawn = yield* queue.withdraw({ decisionId: id, threadId: asker });
        assert.strictEqual(withdrawn.status, "withdrawn");
        assert.strictEqual(yield* Queue.size(delivery.delivered), 0);
        const snapshot = yield* queue.list();
        assert.strictEqual(snapshot.openCount, 0);
        assert.strictEqual(snapshot.decisions[0]?.status, "withdrawn");
      }),
    ),
  );

  it.effect("applies the default at the deadline and tells the asking thread", () =>
    withQueue(5, (queue, delivery) =>
      Effect.gen(function* () {
        yield* queue.start();
        const submitted = yield* queue.submit(submission({ deadlineMinutes: 10 }));
        if (submitted.status !== "open") return assert.fail("expected an open decision");
        yield* TestClock.adjust(Duration.minutes(9));
        assert.strictEqual(yield* Queue.size(delivery.delivered), 0);
        yield* TestClock.adjust(Duration.minutes(1));
        const expired = yield* Queue.take(delivery.delivered);
        assert.strictEqual(expired.id, submitted.decision.id);
        assert.strictEqual(expired.status, "expired");
        assert.deepInclude(expired.resolution, { by: "deadline", optionId: "later" });
        const late = yield* queue
          .answer({ decisionId: expired.id, optionId: "today", by: { kind: "user" } })
          .pipe(Effect.flip);
        assert.strictEqual(late.code, "not_open");
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("expires from stored deadlines after a restart and resends failed deliveries", () =>
    Effect.gen(function* () {
      const delivery = yield* makeDelivery;
      const settings = ServerSettings.layerTest({ decisionQueueLimit: 5 });
      const boot = DecisionQueue.make.pipe(Effect.provide(Layer.merge(delivery.layer, settings)));

      let expiringId: DecisionId | undefined;
      let answeredId: DecisionId | undefined;
      // The first server instance runs its worker, then stops before any deadline.
      yield* Effect.gen(function* () {
        const first = yield* boot;
        yield* first.start();
        const expiring = yield* first.submit(submission({ deadlineMinutes: 5 }));
        const answering = yield* first.submit(submission({ deadlineMinutes: 60 }));
        if (expiring.status !== "open" || answering.status !== "open") {
          return assert.fail("expected open decisions");
        }
        expiringId = expiring.decision.id;
        answeredId = answering.decision.id;
        yield* Ref.set(delivery.failNext, true);
        yield* first.answer({ decisionId: answeredId, optionId: "today", by: { kind: "user" } });
      }).pipe(Effect.scoped);
      assert.strictEqual(yield* Queue.size(delivery.delivered), 0);

      yield* TestClock.adjust(Duration.minutes(6));
      yield* Effect.gen(function* () {
        const second = yield* boot;
        yield* second.start();
        const first = yield* Queue.take(delivery.delivered);
        const next = yield* Queue.take(delivery.delivered);
        assert.deepStrictEqual(
          [first.id, next.id].toSorted(),
          [expiringId!, answeredId!].toSorted(),
        );
        assert.strictEqual(next.status === "expired" ? next.id : first.id, expiringId);
      }).pipe(Effect.scoped);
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

  it.effect("sends through the thread's auto send path with a stable message id", () =>
    Effect.gen(function* () {
      const sent = yield* Queue.unbounded<ThreadManagementService.ThreadManagementSendInput>();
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
      const delivery = yield* DecisionQueue.DecisionDelivery.pipe(
        Effect.provide(
          DecisionQueue.layerThreadDelivery.pipe(
            Layer.provide(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () =>
                  Effect.succeed({ deletedAt: null } as unknown as Effect.Success<
                    ReturnType<
                      ThreadManagementService.ThreadManagementService["Service"]["getThreadShell"]
                    >
                  >),
                // Fails after recording, so the test needs no full send result.
                sendToThread: (input) =>
                  Queue.offer(sent, input).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new ThreadManagementService.ThreadManagementThreadArchivedError({
                          threadId: input.threadId,
                        }),
                      ),
                    ),
                  ),
              }),
            ),
          ),
        ),
      );
      const failure = yield* delivery.deliver(decision).pipe(Effect.flip);
      assert.strictEqual(failure.decisionId, "dec_2");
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
    }),
  );
});
