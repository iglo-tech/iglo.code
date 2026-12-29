import * as Schema from "effect/Schema";
import type {
  BotCardRecord,
  BotCardStatus,
  BotCardSelectionMode,
  BotCardAnswer,
} from "@t3tools/contracts/bots";

const priority = { blocker: 0, decision: 1, question: 2, reply: 3, done: 4 };
export function cardsFor(
  cards: readonly BotCardRecord[],
  status: BotCardStatus,
  botIds: ReadonlySet<string>,
) {
  return cards
    .filter((card) => botIds.has(card.botId) && card.status === status)
    .sort(
      status === "later"
        ? (a, b) => (a.snoozedUntil ?? Infinity) - (b.snoozedUntil ?? Infinity)
        : (a, b) => priority[a.kind] - priority[b.kind] || b.updatedAt - a.updatedAt,
    );
}

const commentFields = {
  id: Schema.String,
  comment: Schema.String,
  previous: Schema.optionalKey(Schema.NullOr(Schema.String)),
};
const Note = Schema.Union([
  Schema.Struct({ ...commentFields, item: Schema.String, label: Schema.String }),
  Schema.Struct({ ...commentFields, source: Schema.String, text: Schema.String }),
]);
export type Note = typeof Note.Type;
export const Draft = Schema.Struct({
  selectedOptionIds: Schema.Array(Schema.String),
  notes: Schema.Array(Note),
  freeText: Schema.String,
  forceNewThread: Schema.Boolean,
});
export type Draft = typeof Draft.Type;
export const emptyDraft: Draft = {
  selectedOptionIds: [],
  notes: [],
  freeText: "",
  forceNewThread: false,
};
export type Change =
  | { option: string; mode: BotCardSelectionMode }
  | { note: Note }
  | { remove: string }
  | { keepOptions: readonly string[] }
  | { forceNewThread: boolean }
  | { freeText: string };
export function changeDraft(draft: Draft, change: Change): Draft {
  if ("freeText" in change || "forceNewThread" in change) return { ...draft, ...change };
  if ("keepOptions" in change)
    return {
      ...draft,
      selectedOptionIds: draft.selectedOptionIds.filter((id) => change.keepOptions.includes(id)),
    };
  if ("remove" in change)
    return { ...draft, notes: draft.notes.filter((n) => n.id !== change.remove) };
  if ("note" in change) {
    const { note } = change;
    const notes = draft.notes.some((n) => n.id === note.id)
      ? draft.notes.map((n) => (n.id === note.id ? note : n))
      : [...draft.notes, note];
    return { ...draft, notes };
  }
  if (change.mode === "none") return draft;
  const ids = draft.selectedOptionIds;
  return {
    ...draft,
    selectedOptionIds:
      change.mode === "single"
        ? [change.option]
        : ids.includes(change.option)
          ? ids.filter((id) => id !== change.option)
          : [...ids, change.option],
  };
}
// Fleet can replace the items of an open card in place. Keep displaced feedback as visible quotes.
export function draftForCard(draft: Draft, card: BotCardRecord): Draft {
  const sources = new Set([
    "title",
    "body",
    ...card.items.map((i) => "item:" + i.id),
    ...card.enrichments.map((e) => "extra:" + e.id),
  ]);
  return {
    ...draft,
    notes: draft.notes.map((note) => {
      if ("source" in note) return sources.has(note.source) ? note : { ...note, source: "body" };
      if (sources.has("item:" + note.item)) return note;
      const { item: _item, label, ...rest } = note;
      return { ...rest, source: "body", text: label };
    }),
  };
}
export function availableChoices(draft: Draft, card: BotCardRecord) {
  if (
    card.selectionMode === "none" ||
    (card.selectionMode === "single" && draft.selectedOptionIds.length > 1)
  )
    return [];
  return draft.selectedOptionIds.filter((id) =>
    card.items.some((item) => item.kind === "option" && item.id === id),
  );
}
export function canAckCard(
  kind: BotCardRecord["kind"],
  selectionMode: BotCardSelectionMode = "none",
) {
  return (kind === "done" || kind === "reply") && selectionMode === "none";
}
export function hasCardAnswer(
  draft: Draft,
  kind: BotCardRecord["kind"],
  hasImages = false,
  selectionMode: BotCardSelectionMode = "none",
) {
  return (
    hasImages ||
    canAckCard(kind, selectionMode) ||
    draft.selectedOptionIds.length > 0 ||
    !!draft.freeText.trim() ||
    draft.notes.some((note) => "text" in note || !!note.comment.trim())
  );
}
export function answerFor(
  draft: Draft,
  kind: BotCardRecord["kind"],
  hasImages = false,
  selectionMode: BotCardSelectionMode = "none",
): BotCardAnswer | null {
  const itemComments = Object.fromEntries(
    draft.notes.flatMap((n) =>
      "item" in n && n.comment.trim() ? [[n.item, n.comment.trim()]] : [],
    ),
  );
  const freeText = [
    ...draft.notes
      .filter((n) => "text" in n)
      .map((c) =>
        ['> "' + c.text.replaceAll("\n", "\n> ") + '"', c.comment.trim()]
          .filter(Boolean)
          .join("\n"),
      ),
    draft.freeText.trim(),
  ]
    .filter(Boolean)
    .join("\n\n");
  if (
    !hasImages &&
    !freeText &&
    !draft.selectedOptionIds.length &&
    !Object.keys(itemComments).length
  )
    return canAckCard(kind, selectionMode) ? { action: "ack" } : null;
  return {
    ...(draft.selectedOptionIds.length ? { selectedOptionIds: draft.selectedOptionIds } : {}),
    ...(Object.keys(itemComments).length ? { itemComments } : {}),
    ...(freeText ? { freeText } : {}),
  };
}
export function validateBotSearch(search: Record<string, unknown>): { card?: string } {
  return typeof search.card === "string" ? { card: search.card } : {};
}
