import { describe, expect, it } from "vite-plus/test";

import { groupTopicsByRole } from "./forkRouter.ts";

const thread = (
  id: string,
  agentRole: string | null,
  updatedAt: string,
  archivedAt: string | null = null,
) => ({
  id,
  title: `Topic ${id}`,
  agentRole,
  updatedAt,
  archivedAt,
});

describe("groupTopicsByRole", () => {
  it("groups open role-bound threads by role, newest first, and leaves the rest out", () => {
    const groups = groupTopicsByRole([
      thread("a", "reviewer", "2026-12-01T00:00:00.000Z"),
      thread("b", "builder", "2026-12-01T00:00:00.000Z"),
      thread("c", "reviewer", "2026-12-03T00:00:00.000Z"),
      thread("d", null, "2026-12-04T00:00:00.000Z"),
      thread("e", "reviewer", "2026-12-04T00:00:00.000Z", "2026-12-04T01:00:00.000Z"),
    ]);
    expect(
      groups.map((group) => [group.role, group.topics.map((topic) => topic.threadId)]),
    ).toEqual([
      ["builder", ["b"]],
      ["reviewer", ["c", "a"]],
    ]);
  });
});
