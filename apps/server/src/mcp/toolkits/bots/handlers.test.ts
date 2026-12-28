import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { bot, layer, target } from "../../../../testkit/Bots.ts";
import { WorkerdBotsClient } from "../../../bots/WorkerdBotsClient.ts";
import { operations } from "./handlers.ts";

it.effect(
  "deduplicates caller cards, preserves summaries and checks external escalation ownership",
  () =>
    Effect.gen(function* () {
      const client = yield* WorkerdBotsClient;
      const worker = operations(client, target, "Task", bot.id);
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
      assert.equal((yield* worker.update({ status: "closed" })).thread.summary, "Waiting.");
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
      assert.deepEqual(external.card.items, [point]);
      assert.equal(external.card.threadId, "other");
      assert.equal(
        (yield* other.resolve({ cardId: external.card.id, status: "dismissed" })).card.status,
        "dismissed",
      );
    }).pipe(Effect.provide(layer)),
);
