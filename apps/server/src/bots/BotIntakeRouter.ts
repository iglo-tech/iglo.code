import { extractJsonObject } from "@t3tools/shared/schemaJson";
import type * as B from "@t3tools/contracts/bots";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Decision, route } from "./BotIntakeRouter.logic.ts";
import type { Generate } from "./BotGeneration.ts";
import type { BotThreads } from "./BotThreads.ts";
import { WorkerdBotsClient, failure } from "./WorkerdBotsClient.ts";

const needsName = (name: string) => !name.trim() || name.trim().toLowerCase() === "new bot";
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
    const message = input.text.trim()
      ? input.text
      : input.attachments?.every((attachment) => attachment.type === "image")
        ? "Image message"
        : "Attachment message";
    const snapshot =
      (!input.text.trim() || input.forceNewThread) && !input.targetThread
        ? undefined
        : yield* client.threads(bot.id, input.targetThread ? "all" : "active");
    const active = snapshot?.threads.slice(0, 25) ?? [];
    if (
      input.targetThread &&
      !snapshot?.threads.some(
        (row) =>
          row.threadId === input.targetThread?.threadId &&
          row.environmentId === input.targetThread.environmentId,
      )
    )
      return yield* failure("Unknown bot thread.");
    let result = route({ ...input, text: message }, active);
    if (!result) {
      const prompt =
        'Choose a clear continuation only. Return JSON {"decision":"existing","threadId":"...","confidence":"high"|"low"} or {"decision":"new","title":"short title"}.\n' +
        encodePrompt({
          brief: bot.brief,
          threads: active.map(({ threadId, title, summary }) => ({ threadId, title, summary })),
          message: input.text,
        });
      // Guessing a thread would hide a broken router, so the sender keeps the message and decides.
      const routerFailure = (detail: string) =>
        failure(
          `Router failed, message not sent. ${detail.slice(0, 300).replace(/[.\s]*$/, ".")} Retry, pick another router model in bot settings, or turn on New thread.`,
        );
      const answer = yield* generate(bot, prompt).pipe(
        Effect.mapError((error) => routerFailure(error.message)),
      );
      const decision = yield* decodeDecision(extractJsonObject(answer)).pipe(
        Effect.mapError(() => routerFailure("The model returned an unusable answer.")),
      );
      if (
        decision.decision === "existing" &&
        decision.confidence === "high" &&
        active.filter((row) => row.threadId === decision.threadId).length !== 1
      )
        return yield* routerFailure("The model did not name one existing thread.");
      result = route(input, active, decision)!;
    }
    const { target, title } = result;
    const { environmentId, threadId } = target ?? (yield* threads.launch(bot, title));
    const { version: fleetVersion } =
      target && snapshot
        ? snapshot
        : yield* client.register(bot.id, { environmentId, threadId, title });
    yield* threads.send(
      { environmentId, threadId },
      message,
      {
        intakeBotId: bot.id,
        cardIds: [],
        fleetVersion,
      },
      input.attachments,
    );
    if (needsName(bot.name)) {
      const generated = yield* generate(
        bot,
        "Return only a 2–5 word bot name describing this first task, in its language.\n" +
          encodePrompt(message),
      ).pipe(Effect.orElseSucceed(() => ""));
      const words = (text: string) =>
        text
          .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 5)
          .map((word) => word.slice(0, 24));
      const suggested = words(generated);
      const fallback = words(message);
      const name = (
        suggested.length >= 2
          ? suggested
          : fallback.length >= 2
            ? fallback
            : [fallback[0] ?? "Task", "Assistant"]
      ).join(" ");
      yield* Effect.gen(function* () {
        const latest = yield* client.getBot(bot.id);
        if (needsName(latest.name)) yield* client.upsert({ ...latest, name });
      }).pipe(Effect.ignore);
    }
    return {
      routedTo: target ? ("existing" as const) : ("new" as const),
      environmentId,
      threadId,
      title,
    };
  });
});
