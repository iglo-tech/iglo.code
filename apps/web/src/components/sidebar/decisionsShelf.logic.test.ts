import type { Decision, DecisionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  decisionDeadlineLabel,
  decisionOutcomeLabel,
  decisionShelfModel,
} from "./decisionsShelf.logic";

const decision = (overrides: Partial<Decision>): Decision => ({
  id: "dec_1" as DecisionId,
  threadId: "thread-1" as ThreadId,
  projectId: "project-1" as ProjectId,
  question: "Which database?",
  context: null,
  options: [
    { id: "pg", label: "Postgres" },
    { id: "sqlite", label: "SQLite" },
  ],
  recommendedOptionId: "pg",
  defaultOptionId: "sqlite",
  createdAt: "2026-12-03T10:00:00.000Z",
  deadlineAt: "2026-12-03T11:00:00.000Z",
  status: "open",
  resolution: null,
  ...overrides,
});

describe("decisionShelfModel", () => {
  it("merges environments, sums their counts and limits, and orders by deadline and recency", () => {
    const model = decisionShelfModel([
      {
        environmentId: "env-a" as EnvironmentId,
        snapshot: {
          limit: 5,
          openCount: 1,
          decisions: [
            decision({ id: "dec_late" as DecisionId, deadlineAt: "2026-12-03T12:00:00.000Z" }),
            decision({
              id: "dec_old" as DecisionId,
              status: "answered",
              resolution: {
                by: "user",
                optionId: "pg",
                text: null,
                at: "2026-12-03T09:00:00.000Z",
              },
            }),
          ],
        },
      },
      { environmentId: "env-b" as EnvironmentId, snapshot: null },
      {
        environmentId: "env-c" as EnvironmentId,
        snapshot: {
          limit: 3,
          openCount: 1,
          decisions: [
            decision({ id: "dec_soon" as DecisionId, deadlineAt: "2026-12-03T10:30:00.000Z" }),
            decision({
              id: "dec_new" as DecisionId,
              status: "expired",
              resolution: {
                by: "deadline",
                optionId: "sqlite",
                text: null,
                at: "2026-12-03T09:30:00.000Z",
              },
            }),
          ],
        },
      },
    ]);
    expect(model.openCount).toBe(2);
    expect(model.limit).toBe(8);
    expect(model.open.map((entry) => entry.decision.id)).toEqual(["dec_soon", "dec_late"]);
    expect(model.resolved.map((entry) => entry.decision.id)).toEqual(["dec_new", "dec_old"]);
  });
});

describe("decision labels", () => {
  const now = Date.parse("2026-12-03T10:00:00.000Z");
  it("counts down to the default in minutes, hours, then days", () => {
    expect(decisionDeadlineLabel("2026-12-03T10:25:00.000Z", now)).toBe("Default in 25m");
    expect(decisionDeadlineLabel("2026-12-03T13:00:00.000Z", now)).toBe("Default in 3h");
    expect(decisionDeadlineLabel("2026-12-05T10:00:00.000Z", now)).toBe("Default in 2d");
    expect(decisionDeadlineLabel("2026-12-03T09:59:00.000Z", now)).toBe("Default applies now");
  });

  it("names who resolved a decision and with which option", () => {
    expect(
      decisionOutcomeLabel(
        decision({
          status: "expired",
          resolution: { by: "deadline", optionId: "sqlite", text: null, at: "x" },
        }),
      ),
    ).toBe("Default applied: SQLite");
    expect(
      decisionOutcomeLabel(
        decision({
          status: "answered",
          resolution: { by: "user", optionId: null, text: "Neither", at: "x" },
        }),
      ),
    ).toBe("Answered");
    expect(
      decisionOutcomeLabel(
        decision({
          status: "withdrawn",
          resolution: { by: "submitter", optionId: null, text: null, at: "x" },
        }),
      ),
    ).toBe("Withdrawn by the agent");
    expect(
      decisionOutcomeLabel(
        decision({
          status: "withdrawn",
          resolution: { by: "thread", optionId: null, text: "archived", at: "x" },
        }),
      ),
    ).toBe("Withdrawn with its thread");
  });
});
