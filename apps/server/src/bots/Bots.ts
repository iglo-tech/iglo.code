import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as BotThreads from "./BotThreads.ts";
import * as BotGeneration from "./BotGeneration.ts";
import * as BotAnswerDelivery from "./BotAnswerDelivery.ts";
import * as BotCardActions from "./BotCardActions.ts";
import * as BotIntakeRouter from "./BotIntakeRouter.ts";
import { WorkerdBotsClient } from "./WorkerdBotsClient.ts";

const make = Effect.gen(function* () {
  const { list, upsert, archive, cards, setStatus, threads: registered } = yield* WorkerdBotsClient;
  const threads = yield* BotThreads.make;
  const generate = yield* BotGeneration.make;
  const delivery = yield* BotAnswerDelivery.make(threads.send, threads.resume);
  const runAction = yield* BotCardActions.make(threads.recent, generate);
  const send = yield* BotIntakeRouter.make(threads, generate);
  const listThreads = Effect.fn("Bots.listThreads")(({ botId }: { botId: string }) =>
    registered(botId, "all"),
  );
  return { listThreads, list, upsert, archive, cards, setStatus, ...delivery, runAction, send };
});
export class Bots extends Context.Service<Bots, Effect.Success<typeof make>>()("t3/bots/Bots") {}
export const layer = Layer.effect(Bots, make);
