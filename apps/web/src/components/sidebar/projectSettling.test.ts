import { describe, expect, it } from "vite-plus/test";

import { dominantImageTint } from "./dominantImageTint";
import {
  type ProjectSettlingGroup,
  type ProjectSettlingThread,
  resolveProjectLastActivity,
  resolveSettledProjectKeys,
  sortProjectsByLastActivity,
} from "./projectSettling";

const NOW = Date.parse("2026-11-28T12:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW - days * 24 * 60 * 60 * 1000).toISOString();

function group(projectKey: string, overrides: Partial<ProjectSettlingGroup> = {}) {
  return {
    projectKey,
    createdAt: daysAgo(100),
    pinned: false,
    memberProjects: [{ environmentId: "env", id: projectKey }],
    ...overrides,
  } satisfies ProjectSettlingGroup;
}

function thread(projectId: string, overrides: Partial<ProjectSettlingThread> = {}) {
  return {
    environmentId: "env",
    projectId,
    archivedAt: null,
    createdAt: daysAgo(60),
    latestUserAuthoredMessageAt: null,
    latestRun: null,
    ...overrides,
  } satisfies ProjectSettlingThread;
}

function settledKeys(input: {
  groups?: ProjectSettlingGroup[];
  threads?: ProjectSettlingThread[];
  settlements?: Parameters<typeof resolveSettledProjectKeys>[0]["settlements"];
  autoSettleAfterDays?: number | null;
}) {
  const groups = input.groups ?? [];
  return [
    ...resolveSettledProjectKeys({
      groups,
      activityByProjectKey: resolveProjectLastActivity(groups, input.threads ?? []),
      settlements: input.settlements ?? {},
      autoSettleAfterDays: input.autoSettleAfterDays === undefined ? 7 : input.autoSettleAfterDays,
      now: NOW,
    }),
  ];
}

describe("resolveSettledProjectKeys", () => {
  it("settles projects with no activity inside the window", () => {
    expect(
      settledKeys({
        groups: [group("idle"), group("busy"), group("fresh", { createdAt: daysAgo(1) })],
        threads: [
          thread("idle", { latestUserAuthoredMessageAt: daysAgo(8) }),
          thread("busy", { latestUserAuthoredMessageAt: daysAgo(8) }),
          thread("busy", {
            latestRun: { requestedAt: null, startedAt: null, completedAt: daysAgo(2) },
          }),
        ],
      }),
    ).toEqual(["idle"]);
  });

  it("ignores archived threads and keeps everything when auto-settle is off", () => {
    const groups = [group("a")];
    const threads = [thread("a", { createdAt: daysAgo(1), archivedAt: daysAgo(1) })];
    expect(settledKeys({ groups, threads })).toEqual(["a"]);
    expect(settledKeys({ groups, threads, autoSettleAfterDays: null })).toEqual([]);
  });

  it("never settles pinned projects", () => {
    expect(
      settledKeys({
        groups: [group("pinned", { pinned: true })],
        settlements: { pinned: { settled: true, at: daysAgo(0) } },
      }),
    ).toEqual([]);
  });

  it("keeps a manual settle until new activity", () => {
    const groups = [group("a")];
    const settlements = { a: { settled: true, at: daysAgo(1) } };
    expect(
      settledKeys({
        groups,
        settlements,
        threads: [thread("a", { latestUserAuthoredMessageAt: daysAgo(2) })],
      }),
    ).toEqual(["a"]);
    expect(
      settledKeys({
        groups,
        settlements,
        threads: [thread("a", { latestUserAuthoredMessageAt: daysAgo(0.5) })],
      }),
    ).toEqual([]);
  });

  it("counts a manual un-settle as activity, so the project stays for another window", () => {
    const groups = [group("a")];
    expect(settledKeys({ groups, settlements: { a: { settled: false, at: daysAgo(3) } } })).toEqual(
      [],
    );
    expect(settledKeys({ groups, settlements: { a: { settled: false, at: daysAgo(8) } } })).toEqual(
      ["a"],
    );
  });

  it("reads activity across every member of a grouped project", () => {
    expect(
      settledKeys({
        groups: [
          group("repo", {
            memberProjects: [
              { environmentId: "env", id: "local" },
              { environmentId: "remote", id: "clone" },
            ],
          }),
        ],
        threads: [
          thread("clone", { environmentId: "remote", latestUserAuthoredMessageAt: daysAgo(1) }),
        ],
      }),
    ).toEqual([]);
  });
});

function pixels(...colors: ReadonlyArray<readonly [number, number, number, number]>) {
  return new Uint8ClampedArray(colors.flat());
}

describe("sortProjectsByLastActivity", () => {
  it("puts pinned first, then the latest user or agent activity, keeping ties in order", () => {
    const groups = [
      group("old"),
      group("agent"),
      group("pinned", { pinned: true }),
      group("user"),
      group("tie-a"),
      group("tie-b"),
    ];
    const threads = [
      thread("old", { latestUserAuthoredMessageAt: daysAgo(30) }),
      thread("agent", {
        latestUserAuthoredMessageAt: daysAgo(20),
        latestRun: { requestedAt: daysAgo(20), startedAt: daysAgo(20), completedAt: daysAgo(1) },
      }),
      thread("user", { latestUserAuthoredMessageAt: daysAgo(2) }),
    ];
    expect(
      sortProjectsByLastActivity(groups, resolveProjectLastActivity(groups, threads)).map(
        (project) => project.projectKey,
      ),
    ).toEqual(["pinned", "agent", "user", "old", "tie-a", "tie-b"]);
  });
});

describe("dominantImageTint", () => {
  it("takes the colour, not the white backdrop around it", () => {
    const white = [255, 255, 255, 255] as const;
    const green = [20, 160, 60, 255] as const;
    expect(dominantImageTint(pixels(white, white, white, green))).toBe("rgb(20 160 60)");
  });

  it("returns null for grey or transparent icons", () => {
    expect(dominantImageTint(pixels([120, 120, 120, 255], [40, 40, 40, 255]))).toBeNull();
    expect(dominantImageTint(pixels([255, 0, 0, 0]))).toBeNull();
  });
});
