import { expect, it } from "vite-plus/test";
import { answerFor, cardsFor, changeDraft, emptyDraft } from "./botCards.logic";
import { bot, card } from "../../../test/fixtures/botFixtures";

it("orders active cards by priority, then most recently updated", () => {
  const cards = [
    card("done", { kind: "done" }),
    card("older"),
    card("question", { kind: "question" }),
    card("newer", { updatedAt: 4 }),
    card("other", { botId: "other" }),
    card("later", { status: "later" }),
    card("stop", { kind: "blocker" }),
  ];
  expect(cardsFor(cards, "open", new Set([bot.id])).map((c) => c.id)).toEqual([
    "stop",
    "newer",
    "older",
    "question",
    "done",
  ]);
});
it("separates selection modes and attaches feedback to each quote", () => {
  const one = changeDraft(emptyDraft, { option: "pilot", mode: "single" });
  const two = changeDraft(one, { option: "all", mode: "multi" });
  expect(changeDraft(one, { option: "all", mode: "single" }).selectedOptionIds).toEqual(["all"]);
  expect(changeDraft(two, { option: "all", mode: "multi" })).toEqual(one);
  const draft = changeDraft(changeDraft(emptyDraft, { quote: "note" }), { quote: "all" });
  expect(answerFor(draft, "decision")).toBeNull();
  expect(answerFor({ ...draft, freeText: " Wait " }, "decision")).toEqual({
    freeText: "Wait",
    itemComments: { note: "Wait", all: "Wait" },
  });
});
