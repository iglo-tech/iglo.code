import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { layer, post } from "../../testkit/Bots.ts";
import { make } from "./BotAnswerDelivery.ts";
import { WorkerdBotsClient, failure } from "./WorkerdBotsClient.ts";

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
    const done = yield* client.post({
      ...post,
      kind: "done",
      items: [{ ...post.items[0], kind: "point" }],
    });
    const result = yield* delivery.answer({
      cardId: done.card.id,
      answer: { action: "ack", itemComments: { a: " " } },
    });
    assert.isNull(result.deliveredTo);
    assert.equal((yield* client.getCard(done.card.id)).status, "answered");
    assert.lengthOf(sent, 1);
    const reply = yield* client.post({ ...post, kind: "reply", items: [] });
    assert.isNull(
      (yield* delivery.answer({ cardId: reply.card.id, answer: { action: "ack" } })).deliveredTo,
    );
    const pending = yield* client.post(post);
    yield* Effect.flip(
      delivery.answerBatch({
        entries: [
          { cardId: pending.card.id, answer: { freeText: "Deliver me" } },
          { cardId: done.card.id, answer: { action: "ack" } },
        ],
      }),
    );
    assert.lengthOf(sent, 1);
    assert.equal((yield* client.getCard(pending.card.id)).status, "open");
    for (const kind of ["reply", "done"] as const) {
      const result = yield* client.post({
        ...post,
        kind,
        items: [{ ...post.items[0], kind: "point" }],
      });
      yield* delivery.answer({
        cardId: result.card.id,
        answer: {
          action: "ack",
          ...(kind === "reply" ? { freeText: "Follow up" } : { itemComments: { a: "Follow up" } }),
        },
      });
      assert.include(sent.at(-1)!, "Follow up");
    }
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "rejects invalid selections and comments before sending and leaves failed deliveries retryable",
  () =>
    Effect.gen(function* () {
      const client = yield* WorkerdBotsClient;
      const { card } = yield* client.post(post);
      const cardId = card.id;
      let attempts = 0;
      const delivery = yield* make(() =>
        Effect.suspend(() => (++attempts === 1 ? Effect.fail(failure("offline")) : Effect.void)),
      );
      const points = yield* client.post({ ...post, items: [{ ...post.items[1], kind: "point" }] });
      yield* Effect.flip(
        delivery.answer({ cardId: points.card.id, answer: { selectedOptionIds: ["b"] } }),
      );
      for (const answer of [
        { selectedOptionIds: ["missing"] },
        { selectedOptionIds: ["a", "a"] },
        { itemComments: { other: "invalid" } },
      ]) {
        yield* Effect.flip(delivery.answer({ cardId, answer }));
      }
      assert.equal(attempts, 0);
      const entry = { cardId, answer: { selectedOptionIds: ["a"] } };
      assert.equal((yield* Effect.flip(delivery.answer(entry))).message, "offline");
      assert.equal((yield* client.getCard(cardId)).status, "open");
      assert.equal((yield* delivery.answer(entry)).card.status, "answered");
      assert.equal(attempts, 2);
    }).pipe(Effect.provide(layer)),
);

it.effect("only commits successful groups and silent acknowledgements across hosts", () =>
  Effect.gen(function* () {
    const client = yield* WorkerdBotsClient;
    const local = yield* client.post(post);
    const remote = yield* client.post({ ...post, environmentId: EnvironmentId.make("peer") });
    const done = yield* client.post({
      ...post,
      kind: "done",
      items: [{ ...post.items[0], kind: "point" }],
    });
    const delivery = yield* make((target) =>
      target.environmentId === post.environmentId ? Effect.fail(failure("offline")) : Effect.void,
    );
    yield* Effect.flip(
      delivery.answerBatch({
        entries: [
          { cardId: local.card.id, answer: { freeText: "Retry" } },
          { cardId: remote.card.id, answer: { freeText: "Proceed" } },
          { cardId: done.card.id, answer: { action: "ack" } },
        ],
      }),
    );
    assert.equal((yield* client.getCard(local.card.id)).status, "open");
    assert.equal((yield* client.getCard(remote.card.id)).status, "answered");
    assert.equal((yield* client.getCard(done.card.id)).status, "answered");
  }).pipe(Effect.provide(layer)),
);
