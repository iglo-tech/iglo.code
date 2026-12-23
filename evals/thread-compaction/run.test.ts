import { expect, test } from "vite-plus/test";
import { cases } from "./cases.ts";
import { grade } from "./grade.ts";

test("keeps literal constraints, referenceable decisions and fresh state over repeated compaction", () => {
  const row = grade(cases[0]);
  expect(Object.entries(row.checks).filter(([, pass]) => !pass)).toEqual([]);
});

test("rejects stale, unsupported and incomplete claims", () => {
  const fixture = cases[0];
  const stale = grade(fixture, fixture.firstReply);
  expect(stale.checks.completedWork).toBe(false);
  expect(stale.checks.nextAction).toBe(false);
  const unsupported = grade(fixture, [
    ...fixture.reply,
    { section: "next", text: "Merge now.", sources: ["invented"] },
  ]);
  expect(unsupported.checks.citedDecision).toBe(false);
});
