import { extractJsonObject } from "@t3tools/shared/schemaJson";
import type * as B from "@t3tools/contracts/bots";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Decision, route } from "./BotIntakeRouter.logic.ts";
import type { Generate } from "./BotGeneration.ts";
import type { BotThreads } from "./BotThreads.ts";
import { WorkerdBotsClient, failure } from "./WorkerdBotsClient.ts";

const decodeDecision = Schema.decodeEffect(Schema.fromJsonString(Decision));
const encodePrompt = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
export const make = Effect.fn("BotIntakeRouter.make")(function* (
  threads: Pick<BotThreads, "launch" | "send">,
  generate: Generate,
) {
  const client = yield* WorkerdBotsClient;
  return Effect.fn("BotIntakeRouter.send")(function* (input: typeof B.IntakeInput.Type) {
    const bot = yield* client.getBot(input.botId);
    if (bot.archived) return yield* failure("Bot is archived.");
    const active =
      input.forceNewThread || input.targetThread
        ? []
        : (yield* client.threads(bot.id)).threads.slice(0, 25);
    let result = route(input, active);
    if (!result) {
      const prompt =
        'Choose a clear continuation only. Return JSON {"decision":"existing","threadId":"...","confidence":"high"|"low"} or {"decision":"new","title":"short title"}.\n' +
        encodePrompt({
          brief: bot.brief,
          threads: active.map(({ threadId, title, summary }) => ({ threadId, title, summary })),
          message: input.text,
        });
      const decision = yield* generate(bot, prompt).pipe(
        Effect.map(extractJsonObject),
        Effect.flatMap(decodeDecision),
        Effect.orElseSucceed(() => null),
      );
      result = route(input, active, decision)!;
    }
    const { target, title } = result;
    const { environmentId, threadId } = target ?? (yield* threads.launch(bot, title));
    if (!target) yield* client.register(bot.id, { environmentId, threadId, title });
    yield* threads.send({ environmentId, threadId }, input.text);
    return {
      routedTo: target ? ("existing" as const) : ("new" as const),
      environmentId,
      threadId,
      title,
    };
  });
});
