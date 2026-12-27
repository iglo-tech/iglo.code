import type {
  BotCardRecord,
  BotCardStatus,
  BotCardSelectionMode,
  BotCardAnswer,
} from "@t3tools/contracts/bots";

const priority = { blocker: 0, decision: 1, question: 2, done: 3 };
export function cardsFor(
  cards: readonly BotCardRecord[],
  status: BotCardStatus,
  botIds: ReadonlySet<string>,
) {
  return cards
    .filter((card) => botIds.has(card.botId) && card.status === status)
    .sort((a, b) => priority[a.kind] - priority[b.kind] || b.updatedAt - a.updatedAt);
}
export type BotCardCitation = { id: string; text: string; comment: string };
export type Draft = {
  selectedOptionIds: readonly string[];
  itemComments: Readonly<Record<string, string>>;
  citations: readonly BotCardCitation[];
  freeText: string;
};
export const emptyDraft: Draft = {
  selectedOptionIds: [],
  itemComments: {},
  citations: [],
  freeText: "",
};
export type Change =
  | { option: string; mode: BotCardSelectionMode }
  | { item: string; comment: string }
  | { citation: BotCardCitation }
  | { removeCitation: string }
  | { freeText: string };
export function changeDraft(draft: Draft, change: Change): Draft {
  if ("freeText" in change) return { ...draft, ...change };
  if ("item" in change) {
    const itemComments = { ...draft.itemComments };
    if (change.comment.trim()) itemComments[change.item] = change.comment.trim();
    else delete itemComments[change.item];
    return { ...draft, itemComments };
  }
  if ("removeCitation" in change)
    return { ...draft, citations: draft.citations.filter((c) => c.id !== change.removeCitation) };
  if ("citation" in change) {
    const { citation } = change;
    const citations = draft.citations.some((c) => c.id === citation.id)
      ? draft.citations.map((c) => (c.id === citation.id ? citation : c))
      : [...draft.citations, citation];
    return { ...draft, citations };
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
export function hasCardAnswer(draft: Draft, kind: BotCardRecord["kind"]) {
  return (
    kind === "done" ||
    draft.selectedOptionIds.length > 0 ||
    draft.citations.length > 0 ||
    !!draft.freeText.trim() ||
    Object.values(draft.itemComments).some((text) => !!text.trim())
  );
}
export function answerFor(draft: Draft, kind: BotCardRecord["kind"]): BotCardAnswer | null {
  const itemComments = Object.fromEntries(
    Object.entries(draft.itemComments)
      .map(([id, text]) => [id, text.trim()])
      .filter(([, text]) => text),
  );
  const freeText = [
    ...draft.citations.map((c) =>
      ['> "' + c.text.replaceAll("\n", "\n> ") + '"', c.comment.trim()].filter(Boolean).join("\n"),
    ),
    draft.freeText.trim(),
  ]
    .filter(Boolean)
    .join("\n\n");
  if (!freeText && !draft.selectedOptionIds.length && !Object.keys(itemComments).length)
    return kind === "done" ? { action: "ack" } : null;
  return {
    ...(draft.selectedOptionIds.length ? { selectedOptionIds: draft.selectedOptionIds } : {}),
    ...(Object.keys(itemComments).length ? { itemComments } : {}),
    ...(freeText ? { freeText } : {}),
  };
}
export function validateBotSearch(search: Record<string, unknown>): { card?: string } {
  return typeof search.card === "string" ? { card: search.card } : {};
}
