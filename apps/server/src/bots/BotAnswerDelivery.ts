import * as Schema from "effect/Schema";
import * as B from "@t3tools/contracts/bots";
import * as Result from "effect/Result";
import * as Effect from "effect/Effect";
import type { BotThreads } from "./BotThreads.ts";
import { WorkerdBotsClient, failure } from "./WorkerdBotsClient.ts";

const validShape = Schema.is(B.BotCardAnswer);
function validAnswer(card: B.BotCardRecord, answer: B.BotCardAnswer) {
  if (!validShape(answer)) return false;
  const ids = answer.selectedOptionIds ?? [];
  const items = new Map(card.items.map((item) => [item.id, item.kind]));
  return (
    (card.selectionMode !== "none" || ids.length === 0) &&
    (card.selectionMode !== "single" || ids.length <= 1) &&
    new Set(ids).size === ids.length &&
    ids.every((id) => items.get(id) === "option") &&
    Object.keys(answer.itemComments ?? {}).every((id) => items.has(id))
  );
}

function formatAnswer(card: B.BotCardRecord, answer: B.BotCardAnswer) {
  const comments = card.items.flatMap(({ id, label }) => {
    const note =
      answer.itemComments && Object.hasOwn(answer.itemComments, id)
        ? answer.itemComments[id]?.trim()
        : undefined;
    return note ? ["- [" + label + "]: " + note] : [];
  });
  const note = answer.freeText?.trim();
  if (
    (card.kind === "done" || card.kind === "reply") &&
    card.selectionMode === "none" &&
    answer.action === "ack" &&
    !comments.length &&
    !note
  )
    return null;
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

function attachmentFallbackText(attachments: readonly B.BotAttachment[]) {
  const count = attachments.length;
  if (attachments.every((attachment) => attachment.type === "image")) {
    return count === 1 ? "[1 image attached]" : `[${count} images attached]`;
  }
  if (attachments.every((attachment) => attachment.type === "file")) {
    return count === 1 ? "[1 file attached]" : `[${count} files attached]`;
  }
  return `[${count} attachments]`;
}

export const make = Effect.fn("BotAnswerDelivery.make")(function* (
  send: BotThreads["send"],
  resume: BotThreads["resume"],
) {
  const client = yield* WorkerdBotsClient;
  const answerBatch = Effect.fn("BotAnswerDelivery.answerBatch")(function* ({
    entries,
  }: typeof B.BatchInput.Type) {
    if (new Set(entries.map((e) => e.cardId)).size !== entries.length)
      return yield* failure("Duplicate card in batch.");
    const { cards, version: fleetVersion } = yield* client.cards({ status: "all" });
    const byId = new Map(cards?.map((card) => [card.id, card]));
    type Pending = { entry: typeof B.AnswerInput.Type; index: number; message: string | null };
    const groups = new Map<string, { target: B.BotTarget; pending: Pending[] }>();
    const resumes: Array<{ card: B.BotCardRecord; run: B.BotRunResume; index: number }> = [];
    for (const [index, entry] of entries.entries()) {
      const card = byId.get(entry.cardId);
      if (!card) return yield* new B.BotsError({ message: "Unknown card", status: 404 });
      if (entry.resume) {
        const runId = B.stuckCardRunId(card);
        if (runId === undefined)
          return yield* new B.BotsError({ message: "Invalid answer", status: 400 });
        resumes.push({ card, run: { ...entry.resume, runId }, index });
        continue;
      }
      if (card.status !== "open" && card.status !== "later")
        return yield* new B.BotsError({ message: "Card is closed", status: 409 });
      if (!validAnswer(card, entry.answer))
        return yield* new B.BotsError({ message: "Invalid answer", status: 400 });
      const { environmentId, threadId } = card;
      const key = environmentId.length + "-" + environmentId + threadId;
      const group = groups.get(key) ?? { target: { environmentId, threadId }, pending: [] };
      const entryAttachments = entry.attachments ?? [];
      const answer =
        entryAttachments.length && !entry.answer.freeText?.trim()
          ? {
              ...entry.answer,
              freeText: attachmentFallbackText(entryAttachments),
            }
          : entry.answer;
      group.pending.push({
        entry: { ...entry, answer },
        index,
        message: formatAnswer(card, answer),
      });
      groups.set(key, group);
    }
    const results: Array<typeof B.AnswerResult.Type> = [];
    let error: B.BotsError | B.BotsUnavailableError | undefined;
    let version = fleetVersion;
    for (const { card, run, index } of resumes) {
      // The card closed because its work went on, so there is nothing left to continue.
      if (card.status !== "open" && card.status !== "later") {
        results[index] = { version, card, deliveredTo: null };
        continue;
      }
      const { environmentId, threadId } = card;
      const target = { environmentId, threadId };
      const answered = yield* Effect.result(
        resume(target, run).pipe(
          Effect.andThen(client.answer({ cardId: card.id, answer: { action: "submit" } })),
          // The work going on closes its card too, and may have done so first.
          Effect.catchIf(
            (cause) => cause._tag === "BotsError" && cause.status === 409,
            () => client.getCard(card.id).pipe(Effect.map((closed) => ({ version, card: closed }))),
          ),
        ),
      );
      if (Result.isFailure(answered)) {
        error ??= answered.failure;
        continue;
      }
      version = answered.success.version;
      results[index] = { ...answered.success, deliveredTo: target };
    }
    for (const { target, pending } of groups.values()) {
      const text = pending
        .map((item) => item.message)
        .filter(Boolean)
        .join("\n\n");
      const cardIds = pending.map(({ entry }) => entry.cardId);
      const attachments = pending.flatMap(({ entry }) => entry.attachments ?? []);
      const delivery = text
        ? yield* Effect.result(send(target, text, { cardIds, fleetVersion }, attachments))
        : undefined;
      const failed = delivery && Result.isFailure(delivery);
      if (failed) error ??= delivery.failure;
      // Fleet's answer transition is irreversible. Silent acknowledgements need no delivery.
      for (const { entry, index, message } of pending) {
        if (failed && message !== null) continue;
        const result = yield* Effect.result(
          client.answer({ cardId: entry.cardId, answer: entry.answer }),
        );
        if (Result.isFailure(result)) {
          error ??= result.failure;
          continue;
        }
        version = result.success.version;
        results[index] = { ...result.success, deliveredTo: message === null ? null : target };
      }
    }
    if (error) return yield* error;
    return { version, results };
  });
  return {
    answerBatch,
    answer: Effect.fn("BotAnswerDelivery.answer")(function* (entry: typeof B.AnswerInput.Type) {
      return (yield* answerBatch({ entries: [entry] })).results[0]!;
    }),
  };
});
