import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { bot, layer, target } from "../../testkit/Bots.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  MessageId,
  NodeId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import * as Layer from "effect/Layer";
import * as F from "../../testkit/PersistenceFixtures.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { fromProjection, make } from "./BotCompletionGuard.ts";
import { failure, WorkerdBotsClient } from "./WorkerdBotsClient.ts";

const state = () =>
  Effect.succeed({ latestUserMessageAt: DateTime.makeUnsafe(1), jobPending: false });
const input = {
  ...target,
  botId: bot.id,
  kind: "done",
  title: "Service health",
  body: "Added and tested the health check.",
} as const;
const recent = () => Effect.succeed(["Add a health check to acme/app."]);

it.effect("rejects done cards with PR or issue references before LLM verification", () =>
  Effect.gen(function* () {
    const client = yield* WorkerdBotsClient;
    let calls = 0;
    const guard = yield* make(state, recent, () => {
      calls++;
      return Effect.succeed('{"verdict":"done","suggestedKind":"reply","reason":"Verified."}');
    });
    const error = yield* Effect.flip(guard.post({ ...input, body: "Merged PR-417." }));
    assert.equal(error._tag, "BotsError");
    assert.match(error.message, /rewrite body.*PR or issue numbers/i);
    assert.equal(calls, 0);
    assert.deepEqual(yield* client.cards({ status: "all" }), { version: 1, cards: [] });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "rejects negative verdicts for proposals, non-execution and open questions without writing",
  () =>
    Effect.gen(function* () {
      const client = yield* WorkerdBotsClient;
      for (const [body, suggestedKind] of [
        ["I would add curl. No changes made.", "reply"],
        ["Wbudowałbym wget. Kod i produkcja bez zmian.", "reply"],
        ["The load is normal. What specifically feels slow?", "question"],
      ] as const) {
        const guard = yield* make(state, recent, (record, prompt) => {
          assert.equal(record.id, bot.id);
          assert.include(prompt, body);
          assert.include(prompt, "Add a health check to acme/app.");
          return Effect.succeed(
            JSON.stringify({ verdict: "not_done", suggestedKind, reason: "Execution is missing." }),
          );
        });
        const error = yield* Effect.flip(guard.post({ ...input, body }));
        assert.include(error.message, "Execution is missing.");
        assert.include(error.message, '"' + suggestedKind + '"');
      }
      assert.deepEqual(yield* client.cards({ status: "all" }), { version: 1, cards: [] });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "posts a neutral reply and prevents closure when generation fails or returns invalid JSON",
  () =>
    Effect.gen(function* () {
      for (const result of [
        Effect.fail(failure("Provider quota exceeded.")),
        Effect.succeed("done"),
        Effect.succeed('{"verdict":"done","suggestedKind":"reply","reason":"OK","extra":true}'),
      ]) {
        const guard = yield* make(state, recent, () => result);
        const { card } = yield* guard.post(input);
        assert.equal(card.kind, "reply");
        assert.equal(card.selectionMode, "none");
        yield* Effect.flip(guard.close(input));
      }
    }).pipe(Effect.provide(layer)),
);

it.effect("delivers a reply when the verifier stalls or bot lookup fails", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const generate = () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
    const guard = yield* make(state, recent, generate);
    const post = yield* guard.post(input).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* TestClock.adjust("35 seconds");
    assert.equal((yield* Fiber.join(post)).card.kind, "reply");
    const client = yield* WorkerdBotsClient;
    const unavailable = yield* make(state, recent, generate).pipe(
      Effect.provideService(WorkerdBotsClient, {
        ...client,
        getBot: () => Effect.fail(failure("Lookup failed.")),
      }),
    );
    assert.equal((yield* unavailable.post(input)).card.kind, "reply");
  }).pipe(Effect.provide(layer)),
);

it.effect("rechecks work and Fleet changes during independent verification", () =>
  Effect.gen(function* () {
    const client = yield* WorkerdBotsClient;
    let busy = false;
    const verdict = '{"verdict":"done","suggestedKind":"reply","reason":"Health check verified."}';
    const guard = yield* make(
      () => Effect.succeed({ latestUserMessageAt: DateTime.makeUnsafe(1), jobPending: busy }),
      recent,
      () => {
        busy = true;
        return Effect.succeed(verdict);
      },
    );
    yield* Effect.flip(guard.post(input));
    const concurrent = yield* make(state, recent, () =>
      client.post({ ...input, kind: "blocker" }).pipe(Effect.orDie, Effect.as(verdict)),
    );
    yield* Effect.flip(concurrent.post(input));
    assert.deepEqual(
      (yield* client.cards({})).cards?.map((c) => c.kind),
      ["blocker"],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("checks live work inside the reporting turn and keeps requests across many wakes", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const id = target.threadId;
    const at = DateTime.makeUnsafe(1);
    const providerThreadId = ProviderThreadId.make("provider");
    const run = F.makeRun(id, RunId.make("active"), at, { status: "running", providerThreadId });
    yield* store.apply(
      F.threadCreatedEvent(
        "create",
        F.makeThread(id, at, {
          activeProviderThreadId: providerThreadId,
          bot: { botId: bot.id, brief: "Help" },
        }),
      ),
    );
    yield* store.apply(F.runEvent("run", "run.created", run));
    yield* store.apply(
      F.messageUpdatedEvent(
        "request",
        F.makeMessage(id, run.userMessageId, at, {
          runId: run.id,
          role: "user",
          text: "Install a health check.",
        }),
      ),
    );
    for (let i = 0; i < 6; i++) {
      const wake = F.makeMessage(id, MessageId.make("wake-" + i), DateTime.makeUnsafe(2 + i), {
        role: "user",
        text: "Synthetic wake",
        ...(i === 0
          ? { delegatedCompletion: { parentRunId: run.id, generation: 1, taskIds: [] } }
          : {
              notification: {
                source: { kind: "command" },
                outcome: "completed",
                summary: "Exited",
              },
            }),
      });
      yield* store.apply(F.messageUpdatedEvent("notify-" + i, wake));
    }
    const tool = F.makeDynamicToolItem(id, TurnItemId.make("tool"), at, {
      runId: run.id,
      status: "running",
      toolName: "iglo_code.bot_card_post",
    });
    yield* store.apply(F.turnItemUpdatedEvent("tool", tool));
    const provider = F.makeProviderThread(id, providerThreadId, at);
    yield* store.apply(
      F.providerThreadUpdatedEvent("busy", {
        ...provider,
        pendingBackgroundTasks: [{ taskId: "job", kind: "monitor", awaited: true }],
      }),
    );
    let calls = 0;
    const guard = yield* fromProjection(
      () => Effect.succeed(false),
      (_, prompt) => {
        calls++;
        assert.include(prompt, "Install a health check.");
        assert.notInclude(prompt, "Synthetic wake");
        return Effect.succeed('{"verdict":"done","suggestedKind":"reply","reason":"Verified."}');
      },
    );
    assert.deepEqual((yield* store.getThreadShell(id))?.pendingBackgroundTasks, []);
    const blocked = Effect.gen(function* () {
      assert.include((yield* Effect.flip(guard.post(input))).message, "background work");
      assert.include((yield* Effect.flip(guard.close(input))).message, "background work");
    });
    yield* blocked;
    yield* store.apply(F.providerThreadUpdatedEvent("free", provider));
    const queued = F.makeRun(id, RunId.make("queued"), at, { ordinal: 2, status: "queued" });
    yield* store.apply(F.runEvent("queue", "run.created", queued));
    yield* blocked;
    const delivery = {
      generation: 1,
      messageId: MessageId.make("result"),
      taskIds: [NodeId.make("child")],
    };
    yield* store.apply(
      F.runEvent("delivery", "run.updated", {
        ...queued,
        status: "completed",
        delegatedCompletion: { disposition: "open", nextGeneration: 2, delivery },
      }),
    );
    yield* blocked;
    yield* store.apply(
      F.runEvent("delivered", "run.updated", {
        ...queued,
        status: "completed",
        delegatedCompletion: { disposition: "open", nextGeneration: 2, delivery: null },
      }),
    );
    assert.equal(calls, 0);
    assert.equal((yield* guard.post(input)).card.kind, "done");
    yield* guard.close(input);
    assert.equal(calls, 1);
    const reply = { ...input, kind: "reply", title: "Status" } as const;
    assert.include((yield* Effect.flip(guard.post(reply))).message, "answer here");
    for (const [i, overrides] of [
      { creationSource: "server" as const },
      { scheduledTaskId: ScheduledTaskId.make("nightly") },
      { createdBy: "agent" as const, creationSource: "mcp" as const },
      {
        context: {
          version: 1 as const,
          records: [],
          botReplyTo: { intakeBotId: bot.id, cardIds: [], fleetVersion: 1 },
        },
      },
    ].entries()) {
      const message = F.makeMessage(
        id,
        MessageId.make("source-" + i),
        DateTime.makeUnsafe(20 + i),
        {
          role: "user",
          ...overrides,
        },
      );
      yield* store.apply(F.messageUpdatedEvent("source-" + i, message));
      assert.equal((yield* guard.post(reply)).card.kind, "reply");
    }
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
