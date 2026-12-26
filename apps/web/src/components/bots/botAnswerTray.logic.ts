import type { BotCardRecord } from "@t3tools/contracts/bots";
import { answerFor, emptyDraft, changeDraft, type Draft, type Change } from "./botCards.logic";

type Entry = { draft: Draft; staged: boolean };
export type Answers = ReadonlyMap<string, Entry>;
type Action =
  | { id: string; change: Change }
  | { id: string; type: "stage" | "edit" | "remove" }
  | { type: "clear"; ids: readonly string[] };
export function updateAnswers(state: Answers, action: Action): Answers {
  const next = new Map(state);
  if ("ids" in action) {
    for (const id of action.ids) next.delete(id);
    return next;
  }
  const { id } = action;
  const draft = state.get(id)?.draft ?? emptyDraft;
  if ("change" in action) next.set(id, { draft: changeDraft(draft, action.change), staged: false });
  else if (action.type === "remove") next.delete(id);
  else next.set(id, { draft, staged: action.type === "stage" && answerFor(draft) !== null });
  return next;
}
export function stagedGroups(cards: readonly BotCardRecord[], state: Answers) {
  const entries = cards.flatMap((card) => {
    const entry = state.get(card.id);
    const answer = entry?.staged && card.status === "open" ? answerFor(entry.draft) : null;
    if (!answer) return [];
    const summary = [
      ...card.items
        .filter((item) => answer.selectedOptionIds?.includes(item.id))
        .map((item) => item.label),
      ...Object.values(answer.itemComments ?? {}),
      answer.freeText,
    ]
      .filter(Boolean)
      .join(" · ");
    return [{ card, summary, input: { cardId: card.id, answer } }];
  });
  const groups = new Map<string, typeof entries>();
  for (const entry of entries) {
    const key = JSON.stringify([entry.card.environmentId, entry.card.threadId]);
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  return groups;
}
