import { expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { stagedGroups, updateAnswers, type Answers } from "./botAnswerTray.logic";
import { card } from "../../../test/fixtures/botFixtures";

it("groups only staged open replies by scoped thread and retains edits across partial sends", () => {
  const cards = [
    card("a"),
    card("b"),
    card("c", { environmentId: EnvironmentId.make("peer") }),
    card("d", { status: "dismissed" }),
  ];
  let state: Answers = new Map();
  for (const { id } of cards) {
    state = updateAnswers(state, { id, change: { option: "pilot", mode: "single" } });
    state = updateAnswers(state, { id, type: "stage" });
  }
  expect([...stagedGroups(cards, state).values()].map((g) => g.map((row) => row.summary))).toEqual([
    ["Gradual rollout", "Gradual rollout"],
    ["Gradual rollout"],
  ]);
  state = updateAnswers(state, { id: "a", type: "edit" });
  state = updateAnswers(state, { id: "b", type: "remove" });
  state = updateAnswers(state, { type: "clear", ids: ["c"] });
  expect(stagedGroups(cards, state).size).toBe(0);
  expect(state.get("a")?.draft.selectedOptionIds).toEqual(["pilot"]);
  expect(state.has("b")).toBe(false);
});
