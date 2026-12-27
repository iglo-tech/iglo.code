import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import { bot } from "../../../test/fixtures/botFixtures";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import {
  hideBotWorkerThreads,
  matchBotProjectKey,
  partitionSidebarBots,
} from "./sidebarBots.logic";

const projectGroups = buildSidebarProjectSnapshots({
  projects: [
    {
      environmentId: EnvironmentId.make("local"),
      id: ProjectId.make("studio-id"),
      title: "Production",
      workspaceRoot: "/work/studio",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      repositoryIdentity: {
        canonicalKey: "github.com/Acme/Studio",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://github.com/acme/studio.git",
        },
      },
    },
  ],
  settings: { sidebarProjectGroupingMode: "separate", sidebarProjectGroupingOverrides: {} },
  primaryEnvironmentId: null,
  resolveEnvironmentLabel: () => null,
}).map((group) => ({ ...group, projectKey: "host/team/repo", displayName: "Production" }));
const key = projectGroups[0]!.projectKey;
const loose = { ...bot, id: "loose", name: "Alerts", projectRepo: null, openCardCount: 3 };
const input = {
  bots: [bot, loose, { ...bot, id: "old", archived: true }],
  projectGroups,
  scopedProjectGroupKeys: null,
  attentionScope: false,
  botsScope: false,
  searchQuery: "",
  activeBotId: null,
};

describe("sidebar bots", () => {
  it("matches complete repository suffixes, project IDs and working directories", () => {
    for (const projectRepo of [" TEAM/Repo ", "acme/STUDIO", "STUDIO-ID", "/work/STUDIO"]) {
      expect(matchBotProjectKey({ ...bot, projectRepo }, projectGroups)).toBe(key);
    }
    for (const projectRepo of [" ", "udio", null])
      expect(matchBotProjectKey({ ...bot, projectRepo }, projectGroups)).toBeNull();
  });
  it("orders active bots and searches by project label", () => {
    const result = partitionSidebarBots(input);
    expect(result.visibleBots).toEqual([loose, bot]);
    expect(result.unassignedBots).toEqual([loose]);
    expect(result.botsByProjectKey.get(key)).toEqual([bot]);
    expect(result.projectDisplayNameByBotId.get(bot.id)).toBe("Production");
    expect(partitionSidebarBots({ ...input, searchQuery: " PRODu " }).visibleBots).toEqual([bot]);
  });
  it("keeps an open bot in attention but never in another project", () => {
    const attention = { ...input, attentionScope: true };
    expect(partitionSidebarBots(attention).visibleBots).toEqual([loose]);
    expect(partitionSidebarBots({ ...attention, activeBotId: bot.id }).visibleBots).toEqual([
      loose,
      bot,
    ]);
    expect(
      partitionSidebarBots({
        ...input,
        activeBotId: loose.id,
        scopedProjectGroupKeys: new Set([key]),
      }).visibleBots,
    ).toEqual([bot]);
    expect(partitionSidebarBots({ ...attention, botsScope: true }).visibleBots).toEqual([
      loose,
      bot,
    ]);
  });
});

it("hides transitive worker descendants in the same environment only", () => {
  const threads = [
    { environmentId: "a", id: "grandchild", delegatedFrom: { threadId: "child" } },
    { environmentId: "a", id: "child", launchedByThreadId: "worker" },
    { environmentId: "a", id: "worker", botId: "release" },
    { environmentId: "b", id: "child", launchedByThreadId: "worker" },
    { environmentId: "a", id: "legacy", isBot: true },
  ];
  expect(hideBotWorkerThreads(threads)).toEqual(threads.slice(3));
});
