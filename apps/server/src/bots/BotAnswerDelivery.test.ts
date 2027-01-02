import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  MessageId,
  PlanId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { BotReplyTo } from "@t3tools/contracts/composerContext";
import { backgroundWorkNotification } from "@t3tools/provider-core/server/notification";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { bot, layer, post, target } from "../../testkit/Bots.ts";
import {
  makeMessage,
  makeRun,
  makeThread,
  makeTurnItem,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { operations } from "../mcp/toolkits/bots/handlers.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BotAnswerDelivery from "./BotAnswerDelivery.ts";
import * as BotCompletionGuard from "./BotCompletionGuard.ts";
import * as BotIntakeRouter from "./BotIntakeRouter.ts";
import * as BotResults from "./BotResults.ts";
import { WorkerdBotsClient, failure } from "./WorkerdBotsClient.ts";

const make = (send: Parameters<typeof BotAnswerDelivery.make>[0]) =>
  BotAnswerDelivery.make(send, () => Effect.void);

const resultsLayer = Layer.merge(
  layer,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect("registers independent split bot topics once without overwriting existing state", () =>
  Effect.gen(function* () {
    const client = yield* WorkerdBotsClient;
    const receive = yield* BotResults.make(target.environmentId);
    const now = DateTime.makeUnsafe(0);
    const split = threadCreatedEvent(
      "launch-split",
      makeThread(target.threadId, now, {
        title: "Split task",
        bot: { botId: bot.id, brief: "Help ship it" },
        launchedByThreadId: ThreadId.make("parent-worker"),
      }),
    );
    yield* receive(split);
    const remoteSplitId = ThreadId.make("remote-split");
    yield* receive(
      threadCreatedEvent(
        "launch-remote-split",
        makeThread(remoteSplitId, now, {
          title: "Remote split task",
          bot: { botId: bot.id, brief: "Help ship it" },
          launchedFrom: {
            environmentId: EnvironmentId.make("peer"),
            threadId: ThreadId.make("remote-parent"),
            title: "Remote parent",
          },
        }),
      ),
    );
    const registered = (yield* client.threads(bot.id, "all")).threads;
    assert.deepEqual(
      registered
        .map(({ threadId, title, status }) => ({ threadId, title, status }))
        .sort((a, b) => a.threadId.localeCompare(b.threadId)),
      [
        { threadId: remoteSplitId, title: "Remote split task", status: "active" },
        { threadId: target.threadId, title: "Split task", status: "active" },
      ],
    );

    // Replay of thread.created must preserve an explicit summary and closed status.
    yield* client.register(bot.id, {
      ...target,
      title: "Split task",
      summary: "Verified and closed.",
      status: "closed",
    });
    yield* receive(split);
    const afterReplay = (yield* client.threads(bot.id, "all")).threads.find(
      (row) => row.threadId === target.threadId,
    );
    assert.equal(afterReplay?.status, "closed");
    assert.equal(afterReplay?.summary, "Verified and closed.");

    // Non-independent, non-launched, or non-bot threads must not register topics.
    const ignored = [
      makeThread(ThreadId.make("top-level"), now, {
        bot: { botId: bot.id, brief: "Help" },
      }),
      makeThread(ThreadId.make("no-bot"), now, {
        launchedByThreadId: ThreadId.make("parent-worker"),
      }),
      makeThread(ThreadId.make("subagent"), now, {
        bot: { botId: bot.id, brief: "Help" },
        launchedByThreadId: ThreadId.make("parent-worker"),
        lineage: {
          rootThreadId: ThreadId.make("parent-worker"),
          parentThreadId: ThreadId.make("parent-worker"),
          relationshipToParent: "subagent",
        },
      }),
      makeThread(ThreadId.make("delegated"), now, {
        bot: { botId: bot.id, brief: "Help" },
        launchedByThreadId: ThreadId.make("parent-worker"),
        delegatedFrom: {
          environmentId: target.environmentId,
          threadId: ThreadId.make("parent-worker"),
          title: "Parent",
        },
      }),
      makeThread(ThreadId.make("review"), now, {
        bot: { botId: bot.id, brief: "Help" },
        launchedByThreadId: ThreadId.make("parent-worker"),
        pullRequests: [
          {
            host: "github.com",
            repository: "acme/app",
            number: 42,
            url: "https://github.com/acme/app/pull/42",
            source: "agent",
            linkedAt: DateTime.formatIso(now),
            snapshot: null,
            stack: null,
            reviewTarget: true,
          },
        ],
      }),
    ];
    for (const [index, thread] of ignored.entries()) {
      yield* receive(threadCreatedEvent("ignored-" + index, thread));
    }
    assert.deepEqual(
      (yield* client.threads(bot.id, "all")).threads.map((row) => row.threadId).sort(),
      [remoteSplitId, target.threadId],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "keeps dashboard cards explicit-only across coordination, feedback acknowledgements, intake, and wakes",
  () =>
    Effect.gen(function* () {
      const client = yield* WorkerdBotsClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const receive = yield* BotResults.make(target.environmentId);
      const guard = yield* BotCompletionGuard.make(
        () => Effect.succeed({ jobPending: false, latestUserMessageAt: DateTime.makeUnsafe(1) }),
        () => Effect.succeed(["Ship release 2.9.0"]),
        () =>
          Effect.succeed('{"verdict":"done","suggestedKind":"reply","reason":"Release verified."}'),
      );
      const { threadId } = target;
      const topicTitle = "Usunięcie etykiety projektu z listy wiadomości Inbox";
      const worker = operations(client, guard, target, topicTitle, bot.id);
      const now = DateTime.makeUnsafe(1);
      const created = threadCreatedEvent(
        "launch",
        makeThread(threadId, now, {
          title: topicTitle,
          bot: { botId: bot.id, brief: "Operate iglo.email" },
          launchedByThreadId: ThreadId.make("coordinator"),
        }),
      );
      yield* store.apply(created);
      yield* receive(created);

      const finishTurn = Effect.fnUntraced(function* (
        ordinal: number,
        promptText: string,
        replyText: string,
        options: {
          readonly botReplyTo?: BotReplyTo | undefined;
          readonly scheduledTaskId?: ScheduledTaskId | undefined;
          readonly notification?: NonNullable<Parameters<typeof makeMessage>[3]>["notification"];
          readonly proposedPlan?: string | undefined;
        } = {},
      ) {
        const at = DateTime.makeUnsafe(ordinal);
        const run = makeRun(threadId, RunId.make("turn-" + ordinal), at, { ordinal });
        yield* store.apply(
          messageUpdatedEvent(
            "prompt-" + ordinal,
            makeMessage(threadId, run.userMessageId, at, {
              runId: run.id,
              role: "user",
              createdBy: "agent",
              creationSource: "mcp",
              text: promptText,
              ...(options.botReplyTo && {
                context: { version: 1, records: [], botReplyTo: options.botReplyTo },
              }),
              ...(options.scheduledTaskId && { scheduledTaskId: options.scheduledTaskId }),
              ...(options.notification && { notification: options.notification }),
            }),
          ),
        );
        if (options.proposedPlan) {
          yield* store.apply(
            turnItemUpdatedEvent(
              "plan-" + ordinal,
              makeTurnItem(threadId, TurnItemId.make("plan-" + ordinal), at, {
                type: "proposed_plan",
                planId: PlanId.make("plan-" + ordinal),
                markdown: options.proposedPlan,
                runId: run.id,
                streaming: false,
              }),
            ),
          );
        }
        yield* store.apply(
          turnItemUpdatedEvent(
            "item-" + ordinal,
            makeTurnItem(threadId, TurnItemId.make("answer-" + ordinal), at, {
              type: "assistant_message",
              phase: "final_answer",
              runId: run.id,
              messageId: MessageId.make("msg-" + ordinal),
              text: replyText,
              streaming: false,
            }),
          ),
        );
        const done = runEvent("done-" + ordinal, "run.updated", run);
        yield* store.apply(done);
        yield* receive(done);
        return run;
      });

      // User replies to an existing decision card ("dzialaj, dowiez to do konca").
      const { card: initial } = yield* worker.post({
        kind: "decision",
        title: "Release decision",
        body: "Proceed with release?",
        items: post.items,
      });
      const delivered: Array<{ text: string; botReplyTo: BotReplyTo | undefined }> = [];
      const delivery = yield* make((_dest, text, botReplyTo) =>
        Effect.sync(() => {
          delivered.push({ text, botReplyTo });
        }),
      );
      yield* delivery.answer({
        cardId: initial.id,
        answer: { freeText: "dzialaj, dowiez to do konca" },
      });
      assert.equal(delivered.length, 1);
      assert.include(delivered[0]!.text, "dzialaj, dowiez to do konca");

      // Coordination turn (WH1 Run 86): bot coordinates via thread_send + bot_thread_update
      // without calling bot_card_post and ends with a plain-text status summary.
      yield* worker.update({
        status: "active",
        summary: "Wydanie 2.9.0 kończy bramkę; czekam na sygnał po weryfikacji na żywo.",
      });
      const run86 = yield* finishTurn(
        86,
        delivered[0]!.text,
        "Wszystko jest już spięte bez dublowania równoległych wydań — bramka kończy ostatnie kroki.",
        { botReplyTo: delivered[0]!.botReplyTo },
      );

      // Feedback acknowledgement turn (WH1 Run 87): user pushes back on FYI spam, bot calls zero
      // tools and writes a 1-sentence Polish acknowledgement without bot_card_post.
      yield* finishTurn(
        87,
        "## Release decision (reply)\nNote: nie rozumiem po co mi piszesz takie FYI ktore nie jest ani pytaniem ani koncem pracy",
        "Racja — nie wystawiam już żadnych kart pośrednich; odezwę się dopiero z gotowym wynikiem końcowym.",
        { botReplyTo: delivered[0]!.botReplyTo },
      );

      // Direct dashboard intake message routed to the existing topic finishing without bot_card_post.
      const intakePayloads: Array<{ text: string; botReplyTo: BotReplyTo | undefined }> = [];
      const intake = yield* BotIntakeRouter.make(
        {
          launch: () => Effect.die("Expected routing to existing thread"),
          send: (_dest, text, botReplyTo) =>
            Effect.sync(() => {
              intakePayloads.push({ text, botReplyTo });
            }),
        },
        () =>
          Effect.succeed(JSON.stringify({ decision: "existing", threadId, confidence: "high" })),
      );
      yield* intake({ botId: bot.id, text: "Check release gate progress", forceNewThread: false });
      assert.equal(intakePayloads.length, 1);
      yield* finishTurn(
        88,
        intakePayloads[0]!.text,
        "Should I keep monitoring the release gate silently?",
        {
          botReplyTo: intakePayloads[0]!.botReplyTo,
          proposedPlan: "## Monitoring plan\n\n1. Watch release gate.\n2. Report once live.",
        },
      );

      // Scheduled task and completed background wake finishing in plain text without bot_card_post.
      yield* finishTurn(89, "Wake", "The background check finished cleanly.", {
        scheduledTaskId: ScheduledTaskId.make("watch"),
        notification: backgroundWorkNotification([
          { kind: "command", outcome: "completed", sourceRunId: run86.id },
        ]),
      });

      // Zero automatic reply cards were created; only the explicit initial card exists.
      const { cards = [] } = yield* client.cards({ botId: bot.id, status: "all" });
      assert.deepEqual(
        cards.map(({ id, kind, status }) => ({ id, kind, status })),
        [{ id: initial.id, kind: "decision", status: "answered" }],
      );
      assert.equal(
        (yield* client.threads(bot.id, "active")).threads[0]?.summary,
        "Wydanie 2.9.0 kończy bramkę; czekam na sygnał po weryfikacji na żywo.",
      );

      // Explicit bot_card_post still delivers cards normally on the same topic.
      const { card: explicit } = yield* worker.post({
        kind: "reply",
        title: "Explicit answer",
        body: "Release 2.9.0 is live and verified.",
      });
      const { cards: afterExplicit = [] } = yield* client.cards({ botId: bot.id, status: "open" });
      assert.deepEqual(
        afterExplicit.map(({ id, kind, body }) => ({ id, kind, body })),
        [{ id: explicit.id, kind: "reply", body: "Release 2.9.0 is live and verified." }],
      );
    }).pipe(Effect.provide(resultsLayer)),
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

it.effect("delivers an ack on a degraded reply card that still has selectionMode choices", () =>
  Effect.gen(function* () {
    const client = yield* WorkerdBotsClient;
    const { card } = yield* client.post(post);
    const degraded = { ...card, kind: "reply" as const };
    const sent: string[] = [];
    const delivery = yield* make((_target, text) =>
      Effect.sync(() => {
        sent.push(text);
      }),
    ).pipe(
      Effect.provideService(WorkerdBotsClient, {
        ...client,
        cards: () => Effect.succeed({ version: 1, cards: [degraded] }),
        answer: () => Effect.succeed({ version: 2, card: { ...degraded, status: "answered" } }),
      }),
    );
    const result = yield* delivery.answer({ cardId: card.id, answer: { action: "ack" } });
    assert.deepEqual(result.deliveredTo, target);
    assert.lengthOf(sent, 1);
    assert.include(sent[0]!, "Action: ack");
  }).pipe(Effect.provide(layer)),
);
