import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { layer, post } from "../../testkit/Bots.ts";
import { make } from "./BotAnswerDelivery.ts";
import { WorkerdBotsClient } from "./WorkerdBotsClient.ts";

it.effect("coalesces structured replies and silently records empty done acknowledgements", () =>
  Effect.gen(function* () {
    const client = yield* WorkerdBotsClient;
    const sent: string[] = [];
    const delivery = yield* make((_target, text) =>
      Effect.sync(() => {
        sent.push(text);
      }),
    );
    const first = yield* client.post(post);
    const second = yield* client.post({ ...post, title: "Next" });
    yield* delivery.answerBatch({
      entries: [
        {
          cardId: first.card.id,
          answer: { selectedOptionIds: ["a"], itemComments: { b: "Minimal" }, freeText: "Please" },
        },
        { cardId: second.card.id, answer: { action: "decline" } },
      ],
    });
    assert.deepEqual(sent, [
      "## Choose (question)\nSelected: One\n- [Two]: Minimal\nNote: Please\n\n## Next (question)\nAction: decline",
    ]);
    const done = yield* client.post({ ...post, kind: "done" });
    const result = yield* delivery.answer({
      cardId: done.card.id,
      answer: { action: "ack", itemComments: { a: " " } },
    });
    assert.isNull(result.deliveredTo);
    assert.equal((yield* client.getCard(done.card.id)).status, "answered");
    assert.lengthOf(sent, 1);
    const pending = yield* client.post(post);
    yield* Effect.flip(
      delivery.answerBatch({
        entries: [
          { cardId: pending.card.id, answer: { freeText: "Deliver me" } },
          { cardId: done.card.id, answer: { action: "ack" } },
        ],
      }),
    );
    assert.include(sent[1] ?? "", "Deliver me");
  }).pipe(Effect.provide(layer)),
);
