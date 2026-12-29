import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { bot, layer, target } from "../../testkit/Bots.ts";
import { make } from "./BotIntakeRouter.ts";
import { WorkerdBotsClient, failure } from "./WorkerdBotsClient.ts";

it.effect(
  "skips generation for empty, explicit and forced intake and accepts only known high-confidence matches",
  () =>
    Effect.gen(function* () {
      const client = yield* WorkerdBotsClient;
      let calls = 0;
      let launches = 0;
      const sent: string[] = [];
      let reply: string | null = null;
      const send = yield* make(
        {
          launch: () =>
            Effect.sync(() => ({ ...target, threadId: ThreadId.make("t" + ++launches) })),
          send: (to) =>
            Effect.gen(function* () {
              if (to.threadId !== target.threadId)
                assert.isTrue(
                  (yield* client.threads(bot.id).pipe(Effect.orDie)).threads.some(
                    (t) => t.threadId === to.threadId,
                  ),
                );
              sent.push(to.threadId);
            }),
        },
        () => {
          calls++;
          return reply === null ? Effect.fail(failure("offline")) : Effect.succeed(reply);
        },
      );
      const input = { botId: bot.id, text: "Help" };
      yield* send(input);
      yield* Effect.flip(send({ ...input, targetThread: target }));
      yield* client.register(bot.id, { ...target, title: "Explicit" });
      yield* send({ ...input, targetThread: target, forceNewThread: true });
      yield* send({ ...input, forceNewThread: true });
      assert.deepEqual(sent, ["t1", "worker", "t2"]);
      assert.equal(calls, 0);
      reply = JSON.stringify({ decision: "existing", confidence: "high", threadId: "t1" });
      reply = "```json\n" + reply + "\n```";
      assert.equal((yield* send(input)).threadId, "t1");
      for (const value of [
        null,
        "invalid",
        JSON.stringify({ decision: "existing", confidence: "low", threadId: "t1" }),
        JSON.stringify({ decision: "existing", confidence: "high", threadId: "other" }),
      ]) {
        reply = value;
        assert.equal((yield* send(input)).routedTo, "new");
      }
      assert.equal(calls, 5);
    }).pipe(Effect.provide(layer)),
);
