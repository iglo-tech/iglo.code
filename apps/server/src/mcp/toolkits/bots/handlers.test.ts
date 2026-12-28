import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as BotCompletionGuard from "../../../bots/BotCompletionGuard.ts";
import * as Effect from "effect/Effect";
import { bot, layer, target } from "../../../../testkit/Bots.ts";
import { WorkerdBotsClient } from "../../../bots/WorkerdBotsClient.ts";
import { operations } from "./handlers.ts";

const idle = { jobPending: false, latestUserMessageAt: DateTime.makeUnsafe(1) };
const done = {
  kind: "done",
  title: "Fixed",
  body: "Added the health check and verified it.",
} as const;
const accepted =
  '{"verdict":"done","suggestedKind":"reply","reason":"Verified the requested change."}';
it.effect(
  "deduplicates caller cards, preserves summaries and checks external escalation ownership",
  () =>
    Effect.gen(function* () {
      const client = yield* WorkerdBotsClient;
      const guard = yield* BotCompletionGuard.make(
        () => Effect.succeed(idle),
        () => Effect.succeed(["Add a health check"]),
        () => Effect.succeed(accepted),
      );
      const worker = operations(client, guard, target, "Task", bot.id);
      const input = { kind: "blocker", title: "Help", body: "Blocked", dedupeKey: "one" } as const;
      const option = { kind: "option", id: "pilot", label: "Start a pilot" } as const;
      const point = { kind: "point", id: "timing", label: "Takes two days" } as const;
      const error = yield* Effect.flip(worker.post({ ...input, items: [point, option] }));
      assert.notProperty(error, "status");
      assert.match(error.message, /option.*description.*body/i);
      assert.isEmpty((yield* client.threads(bot.id)).threads);
      const { card } = yield* worker.post(input);
      assert.equal((yield* worker.post({ ...input, title: "Updated" })).card.id, card.id);
      yield* worker.update({ summary: "Waiting." });
      const closed = yield* worker.update({ status: "closed" });
      assert.equal(closed.thread.summary, "Waiting.");
      yield* worker.update({ summary: "Checking a follow-up." });
      const [updated] = (yield* client.threads(bot.id, "closed")).threads;
      assert.equal(updated?.summary, "Checking a follow-up.");
      assert.equal(updated?.lastReportVersion, closed.version);
      assert.isEmpty((yield* client.threads(bot.id)).threads);
      const other = operations(client, { ...target, threadId: ThreadId.make("other") }, "External");
      yield* Effect.flip(other.resolve({ cardId: card.id, status: "dismissed" }));
      assert.equal(
        (yield* worker.resolve({ cardId: card.id, status: "answered" })).card.status,
        "answered",
      );
      const external = yield* other.post({
        ...input,
        botId: bot.id,
        items: [point],
        selectionMode: "none",
      });
      yield* Effect.flip(worker.update({ status: "closed" }));
      yield* worker.post(done);
      assert.equal((yield* worker.update({ status: "closed" })).thread.summary, "Waiting.");
      assert.deepEqual(
        (yield* client.threads(bot.id)).threads.map((t) => t.threadId),
        ["other"],
      );
      assert.deepEqual(external.card.items, [point]);
      assert.equal(external.card.threadId, "other");
      assert.equal(
        (yield* other.resolve({ cardId: external.card.id, status: "dismissed" })).card.status,
        "dismissed",
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "blocks completion and closure during work and requires a report for the latest request",
  () =>
    Effect.gen(function* () {
      const client = yield* WorkerdBotsClient;
      let calls = 0;
      let state: BotCompletionGuard.State = idle;
      const guard = yield* BotCompletionGuard.make(
        () => Effect.succeed(state),
        () => Effect.succeed(["Add a health check"]),
        () => {
          calls++;
          return Effect.succeed(accepted);
        },
      );
      const worker = operations(client, guard, target, "Worker", bot.id);
      const close = worker.update({ status: "closed" });
      yield* Effect.flip(close);
      for (const kind of ["reply", "done"] as const) {
        for (const choices of [
          { selectionMode: "single" },
          { selectionMode: "multi" },
          { items: [{ kind: "option", id: "a", label: "One" }] },
        ] as const) {
          const error = yield* Effect.flip(worker.post({ ...done, kind, ...choices }));
          assert.match(error.message, /decision.*question/);
          assert.notProperty(error, "status");
        }
      }
      assert.equal(calls, 0);
      const first = yield* worker.post(done);
      assert.equal(first.card.kind, "done");
      assert.equal(first.card.selectionMode, "none");
      for (const work of [
        { jobPending: true },
        { runningSubagentCount: 1 },
        { pendingBackgroundTasks: [{ taskId: "a", kind: "command", awaited: true }] },
      ] as const) {
        state = { ...idle, ...work };
        yield* Effect.flip(worker.post(done));
        yield* Effect.flip(close);
      }
      state = idle;
      for (const kind of ["question", "decision", "blocker", "reply"] as const) {
        const { card } = yield* worker.post({ ...done, kind, dedupeKey: "pending" });
        yield* Effect.flip(close);
        yield* client.setStatus({ cardId: card.id, status: "later" });
        yield* Effect.flip(close);
        if (kind !== "reply") yield* Effect.flip(worker.post({ ...done, dedupeKey: "different" }));
      }
      assert.equal(calls, 1);
      yield* worker.post({ ...done, kind: "blocker", dedupeKey: "pending" });
      const replacement = yield* worker.post({ ...done, dedupeKey: "pending" });
      assert.isFalse(replacement.created);
      assert.equal((yield* close).thread.status, "closed");
      state = { ...idle, latestUserMessageAt: DateTime.makeUnsafe(2) };
      yield* client.answer({ cardId: first.card.id, answer: { action: "ack" } });
      yield* Effect.flip(close);
      yield* worker.post({ ...done, kind: "reply" });
      assert.equal((yield* client.threads(bot.id)).threads[0]?.status, "active");
    }).pipe(Effect.provide(layer)),
);
