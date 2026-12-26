import type * as B from "@t3tools/contracts/bots";
import * as Result from "effect/Result";
import * as Effect from "effect/Effect";
import type { BotThreads } from "./BotThreads.ts";
import { WorkerdBotsClient, failure } from "./WorkerdBotsClient.ts";

function formatAnswer(card: B.BotCardRecord, answer: B.BotCardAnswer) {
  const comments = card.items.flatMap(({ id, label }) => {
    const note =
      answer.itemComments && Object.hasOwn(answer.itemComments, id)
        ? answer.itemComments[id]?.trim()
        : undefined;
    return note ? ["- [" + label + "]: " + note] : [];
  });
  const note = answer.freeText?.trim();
  if (card.kind === "done" && answer.action === "ack" && !comments.length && !note) return null;
  const selected = card.items
    .filter((item) => answer.selectedOptionIds?.includes(item.id))
    .map((item) => item.label);
  return [
    "## " + card.title + " (" + card.kind + ")",
    answer.action && "Action: " + answer.action,
    selected.length ? "Selected: " + selected.join(", ") : "",
    ...comments,
    note && "Note: " + note,
  ]
    .filter(Boolean)
    .join("\n");
}

export const make = Effect.fn("BotAnswerDelivery.make")(function* (send: BotThreads["send"]) {
  const client = yield* WorkerdBotsClient;
  const answerBatch = Effect.fn("BotAnswerDelivery.answerBatch")(function* ({
    entries,
  }: typeof B.BatchInput.Type) {
    if (new Set(entries.map((e) => e.cardId)).size !== entries.length)
      return yield* failure("Duplicate card in batch.");
    const groups = new Map<string, { target: B.BotTarget; messages: string[] }>();
    // Fleet commits each answer separately. A later conflict must not strand earlier replies.
    const results: Array<typeof B.AnswerResult.Type> = [];
    let error: B.BotsError | B.BotsUnavailableError | undefined;
    for (const entry of entries) {
      const answered = yield* Effect.result(client.answer(entry));
      if (Result.isFailure(answered)) {
        error = answered.failure;
        break;
      }
      const result = answered.success;
      const { environmentId, threadId } = result.card;
      const message = formatAnswer(result.card, entry.answer);
      const target = { environmentId, threadId };
      if (message) {
        const key = environmentId.length + "-" + environmentId + threadId;
        const group = groups.get(key) ?? { target, messages: [] };
        group.messages.push(message);
        groups.set(key, group);
      }
      results.push({ ...result, deliveredTo: message ? target : null });
    }
    for (const { target, messages } of groups.values()) {
      const sent = yield* Effect.result(send(target, messages.join("\n\n")));
      if (Result.isFailure(sent)) error ??= sent.failure;
    }
    if (error) return yield* error;
    return { version: results[results.length - 1]!.version, results };
  });
  return {
    answerBatch,
    answer: Effect.fn("BotAnswerDelivery.answer")(function* (entry: typeof B.AnswerInput.Type) {
      return (yield* answerBatch({ entries: [entry] })).results[0]!;
    }),
  };
});
