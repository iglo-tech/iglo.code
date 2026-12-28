import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  MessageId,
  PlanId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { bot, layer, post, target } from "../../testkit/Bots.ts";
import {
  makeRun,
  makeThread,
  makeTurnItem,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { make } from "./BotAnswerDelivery.ts";
import * as BotResults from "./BotResults.ts";
import { WorkerdBotsClient, failure } from "./WorkerdBotsClient.ts";

it.effect("keeps a split plan and its unreported follow-up replyable only in their own topic", () =>
  Effect.gen(function* () {
    const client = yield* WorkerdBotsClient;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const { environmentId, threadId } = target;
    const receive = yield* BotResults.make(environmentId);
    const created = threadCreatedEvent(
      "launch",
      makeThread(threadId, DateTime.makeUnsafe(0), {
        bot: { botId: bot.id, brief: "Help ship it" },
        title: "Pilot",
        interactionMode: "plan",
        launchedByThreadId: ThreadId.make("release"),
      }),
    );
    yield* store.apply(created);
    yield* receive(created);
    assert.equal((yield* client.threads(bot.id)).threads[0]?.title, "Pilot");
    yield* client.post({ ...post, environmentId: EnvironmentId.make("peer") });
    const cards = client
      .cards({ botId: bot.id, status: "all" })
      .pipe(
        Effect.map(({ cards }) => cards?.filter((c) => c.environmentId === environmentId) ?? []),
      );
    const finish = Effect.fnUntraced(function* (ordinal: number, start: number) {
      const now = DateTime.makeUnsafe(start);
      const run = makeRun(threadId, RunId.make("run-" + ordinal), now, { ordinal });
      const itemId = TurnItemId.make("item-" + ordinal);
      const item =
        ordinal === 1
          ? makeTurnItem(threadId, itemId, now, {
              runId: run.id,
              type: "proposed_plan",
              planId: PlanId.make("pilot"),
              markdown: "## Plan",
              streaming: false,
            })
          : makeTurnItem(threadId, itemId, now, {
              runId: run.id,
              type: "assistant_message",
              messageId: MessageId.make("reply-" + ordinal),
              phase: "final_answer",
              text: "Who should join?",
              streaming: false,
            });
      yield* store.apply(turnItemUpdatedEvent("item-" + ordinal, item));
      const event = runEvent("done-" + ordinal, "run.updated", run);
      yield* store.apply(event);
      return event;
    });
    const first = yield* finish(1, 0);
    yield* receive(first);
    yield* receive(first);
    const [plan] = yield* cards;
    assert.isDefined(plan);
    assert.deepInclude(plan, { ...target, kind: "done", title: "Pilot", body: "## Plan" });
    const sent: string[] = [];
    const delivery = yield* make((destination, text) =>
      Effect.sync(() => {
        assert.deepEqual(destination, target);
        sent.push(text);
      }),
    );
    const { thread: previous } = yield* client.register(bot.id, {
      ...target,
      title: "Pilot",
      status: "closed",
    });
    yield* delivery.answer({ cardId: plan.id, answer: { freeText: "Continue" } });
    yield* receive(first);
    assert.lengthOf(yield* cards, 1);
    const second = yield* finish(2, previous.updatedAt + 1);
    yield* receive(second);
    const reply = (yield* cards).find((card) => card.id !== plan.id);
    assert.isDefined(reply);
    assert.equal(reply.body, "Who should join?");
    yield* delivery.answer({ cardId: reply.id, answer: { action: "ack" } });
    yield* receive(second);
    assert.lengthOf(yield* cards, 2);
    assert.lengthOf(sent, 1);
    yield* client.register(bot.id, { ...target, title: "Pilot", status: "active" });
    const { card: decision } = yield* client.post(post);
    const reported = yield* finish(3, decision.createdAt);
    yield* receive(reported);
    for (const status of ["later", "dismissed"] as const) {
      yield* client.setStatus({ cardId: decision.id, status });
      yield* receive(reported);
    }
    assert.lengthOf(yield* cards, 3);
    const { card: resolved } = yield* client.post(post);
    const answered = yield* finish(4, resolved.createdAt);
    const { card: prior } = yield* client.answer({
      cardId: resolved.id,
      answer: { action: "ack" },
    });
    yield* receive(answered);
    assert.lengthOf(yield* cards, 4);
    const closed = yield* finish(5, prior.updatedAt + 1);
    yield* client.register(bot.id, { ...target, title: "Pilot", status: "closed" });
    yield* receive(created);
    yield* receive(closed);
    assert.lengthOf(yield* cards, 4);
    assert.equal((yield* client.threads(bot.id, "closed")).threads[0]?.threadId, threadId);
  }).pipe(
    Effect.provide(
      Layer.merge(
        layer,
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(SqlitePersistence.layerMemory),
        ),
      ),
    ),
  ),
);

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
