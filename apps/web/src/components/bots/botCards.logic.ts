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
export type Draft = {
  selectedOptionIds: readonly string[];
  quoted: readonly string[];
  freeText: string;
};
export const emptyDraft: Draft = { selectedOptionIds: [], quoted: [], freeText: "" };
export type Change =
  | { option: string; mode: BotCardSelectionMode }
  | { quote: string }
  | { freeText: string };
function toggle(ids: readonly string[], id: string) {
  return ids.includes(id) ? ids.filter((i) => i !== id) : [...ids, id];
}
export function changeDraft(draft: Draft, change: Change): Draft {
  if ("freeText" in change) return { ...draft, ...change };
  if ("quote" in change) return { ...draft, quoted: toggle(draft.quoted, change.quote) };
  if (change.mode === "none") return draft;
  return {
    ...draft,
    selectedOptionIds:
      change.mode === "single" ? [change.option] : toggle(draft.selectedOptionIds, change.option),
  };
}
export function answerFor(draft: Draft, kind: BotCardRecord["kind"]): BotCardAnswer | null {
  const freeText = draft.freeText.trim();
  if (!freeText && !draft.selectedOptionIds.length) {
    if (kind !== "done") return null;
    if (!draft.quoted.length) return { action: "ack" };
  }
  return {
    ...(draft.selectedOptionIds.length ? { selectedOptionIds: draft.selectedOptionIds } : {}),
    ...(draft.quoted.length
      ? { itemComments: Object.fromEntries(draft.quoted.map((id) => [id, freeText || "✓"])) }
      : {}),
    ...(freeText ? { freeText } : {}),
  };
}
