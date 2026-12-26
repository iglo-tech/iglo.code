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
export type Draft = Required<Omit<BotCardAnswer, "action">>;
export const emptyDraft: Draft = { selectedOptionIds: [], itemComments: {}, freeText: "" };
export type Change =
  | { option: string; mode: BotCardSelectionMode }
  | { item: string; text: string }
  | { freeText: string };
export function changeDraft(draft: Draft, change: Change): Draft {
  if ("freeText" in change) return { ...draft, ...change };
  if ("item" in change)
    return { ...draft, itemComments: { ...draft.itemComments, [change.item]: change.text } };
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
export function hasDraftContent(draft: Draft) {
  return (
    draft.selectedOptionIds.length > 0 ||
    !!draft.freeText.trim() ||
    Object.values(draft.itemComments).some((x) => x.trim())
  );
}
export function answerFor(draft: Draft): BotCardAnswer | null {
  if (!hasDraftContent(draft)) return null;
  const comments = Object.entries(draft.itemComments).filter(([, text]) => text.trim());
  return {
    ...(draft.selectedOptionIds.length ? { selectedOptionIds: draft.selectedOptionIds } : {}),
    ...(comments.length ? { itemComments: Object.fromEntries(comments) } : {}),
    ...(draft.freeText.trim() ? { freeText: draft.freeText.trim() } : {}),
  };
}
