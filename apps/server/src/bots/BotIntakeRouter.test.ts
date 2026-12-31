import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { layer, bot, target } from "../../testkit/Bots.ts";
import { make } from "./BotIntakeRouter.ts";
import { WorkerdBotsClient, failure } from "./WorkerdBotsClient.ts";

it.effect.each([
  { initial: "New bot", expected: "Release Monitor" },
  { initial: "My desk", expected: "My desk" },
  { initial: " NEW BOT ", expected: "Review release notes" },
] as const)("names first intake for $initial", ({ initial, expected }) =>
  Effect.gen(function* () {
    const client = yield* WorkerdBotsClient;
    yield* client.upsert({ ...bot, name: initial, brief: "Monitor" });
    let calls = 0;
    const send = yield* make(
      { launch: () => Effect.succeed(target), send: () => Effect.void },
      () => {
        calls++;
        return initial === "New bot"
          ? Effect.succeed("Release Monitor")
          : Effect.fail(failure("offline"));
      },
    );
    yield* send({ botId: bot.id, text: "Review release notes!", forceNewThread: true });
    const saved = yield* client.getBot(bot.id);
    assert.equal(saved.name, expected);
    assert.equal(saved.brief, "Monitor");
    assert.equal(calls, initial === "My desk" ? 0 : 1);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  {
    name: "the router model fails",
    answer: Effect.fail(failure("Antigravity: Your usage limit has been reached.")),
    reason: "Your usage limit has been reached.",
  },
  { name: "the answer is not a decision", answer: Effect.succeed("Sure!"), reason: "unusable" },
  {
    name: "the chosen thread is unknown",
    answer: Effect.succeed('{"decision":"existing","threadId":"gone","confidence":"high"}'),
    reason: "did not name one existing thread",
  },
])("sends nothing and reports why when $name", ({ answer, reason }) =>
  Effect.gen(function* () {
    const client = yield* WorkerdBotsClient;
    yield* client.register(bot.id, { ...target, title: "Current work" });
    const delivered: string[] = [];
    const send = yield* make(
      {
        launch: () => Effect.sync(() => delivered.push("launch")).pipe(Effect.as(target)),
        send: () => Effect.sync(() => void delivered.push("send")),
      },
      () => answer,
    );
    const error = yield* send({ botId: bot.id, text: "Continue" }).pipe(Effect.flip);
    assert.include(error.message, "message not sent");
    assert.include(error.message, reason);
    assert.deepEqual(delivered, []);

    yield* send({ botId: bot.id, text: "Continue", forceNewThread: true });
    assert.deepEqual(delivered, ["launch", "send"]);
  }).pipe(Effect.provide(layer)),
);
