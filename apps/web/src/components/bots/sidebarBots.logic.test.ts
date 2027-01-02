import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  derivePendingBackgroundWork,
  deriveRunningSubagents,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import { makeThreadFixture } from "../../test-fixtures";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { describe, expect, it } from "vite-plus/test";
import { bot, card } from "../../../test/fixtures/botFixtures";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import {
  collectWorkingBotProjectKeys,
  hideBotWorkerThreads,
  selectWorkingBotThreads,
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
  it("scopes snoozed cards by project, attention, active route and plain title", () => {
    const pilot = card("pilot", { status: "later", title: "Check **pilot** rollout" });
    const alert = card("notice", { status: "later", botId: loose.id });
    const cards = {
      ...input,
      snoozedCards: [pilot, alert, card("old", { status: "later", botId: "old" })],
    };
    const scoped = { ...cards, scopedProjectGroupKeys: new Set([key]) };
    expect(partitionSidebarBots(scoped).snoozedBotCards).toEqual([pilot]);
    expect(partitionSidebarBots({ ...scoped, botsScope: true }).snoozedBotCards).toEqual([
      pilot,
      alert,
    ]);
    expect(
      partitionSidebarBots({ ...cards, searchQuery: "Pilot rollout" }).snoozedBotCards,
    ).toEqual([pilot]);
    const attention = { ...cards, attentionScope: true };
    expect(partitionSidebarBots(attention).snoozedBotCards).toEqual([]);
    expect(
      partitionSidebarBots({ ...attention, activeBotId: bot.id, selectedCardId: pilot.id })
        .snoozedBotCards,
    ).toEqual([pilot]);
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

it("follows linked delegations using the origin environment even when worker IDs collide", () => {
  const threads = [
    { environmentId: "b", id: "grandchild", launchedByThreadId: "remote" },
    { environmentId: "b", id: "remote", delegatedFrom: { environmentId: "a", threadId: "worker" } },
    { environmentId: "a", id: "worker", botId: "release" },
    { environmentId: "b", id: "worker" },
    {
      environmentId: "a",
      id: "ordinary",
      delegatedFrom: { environmentId: "b", threadId: "worker" },
    },
  ];
  expect(hideBotWorkerThreads(threads)).toEqual(threads.slice(3));
});

it("hides launches and linked delegations from a local worker subagent", () => {
  const threads = [
    {
      environmentId: "b",
      id: "remote",
      delegatedFrom: { environmentId: "a", threadId: "subagent" },
    },
    { environmentId: "a", id: "launched", launchedByThreadId: "subagent" },
    { environmentId: "a", id: "subagent", lineage: { parentThreadId: "worker" } },
    { environmentId: "a", id: "worker", botId: "release" },
    { environmentId: "b", id: "subagent", lineage: { parentThreadId: "worker" } },
  ];
  expect(hideBotWorkerThreads(threads)).toEqual(threads.slice(4));
});

it("groups working descendants under visible workers in latest activity order", () => {
  const idle = makeThreadFixture({ id: ThreadId.make("idle"), botId: bot.id, runtime: null });
  const local = makeThreadFixture({
    id: ThreadId.make("local"),
    launchedByThreadId: idle.id,
    runtime: null,
  });
  const remote = makeThreadFixture({
    environmentId: EnvironmentId.make("peer"),
    title: "Run tests",
    remoteWorking: true,
    updatedAt: "2026-03-01T00:00:00Z",
    delegatedFrom: { environmentId: local.environmentId, threadId: local.id, title: local.title },
  });
  const direct = makeThreadFixture({
    id: ThreadId.make("direct"),
    botId: bot.id,
    launchedByThreadId: idle.id,
    remoteWorking: true,
    updatedAt: "2026-02-01T00:00:00Z",
    runningSubagentCount: 1,
  });
  const ordinary = makeThreadFixture({ remoteWorking: true });
  const other = makeThreadFixture({
    id: ThreadId.make("other"),
    botId: "other",
    remoteWorking: true,
  });
  const threads = [ordinary, other, direct, remote, local, idle];
  expect(selectWorkingBotThreads(threads, new Set([bot.id]))).toEqual([
    {
      thread: idle,
      botId: bot.id,
      updatedAt: remote.updatedAt,
      activeChildCount: 1,
      working: true,
      issue: null,
      activeChildTitles: ["Run tests"],
    },
    {
      thread: direct,
      botId: bot.id,
      updatedAt: direct.updatedAt,
      activeChildCount: 1,
      working: true,
      issue: null,
      activeChildTitles: [],
    },
  ]);
  expect(selectWorkingBotThreads([idle, local, ordinary], new Set([bot.id]))).toEqual([]);
  for (const open of [{ ...idle, settledOverride: "settled" as const }, idle, local])
    expect(
      selectWorkingBotThreads(
        [open === local ? idle : open, local, ordinary],
        new Set([bot.id]),
        0,
        scopedThreadKey(scopeThreadRef(open.environmentId, open.id)),
      ),
    ).toMatchObject([{ thread: { id: idle.id }, working: false, issue: null }]);
});

it("counts a direct subagent once and includes its separately launched child", () => {
  const worker = makeThreadFixture({ botId: bot.id, remoteWorking: true, runningSubagentCount: 1 });
  const child = makeThreadFixture({
    id: ThreadId.make("subagent"),
    title: "Prepare",
    remoteWorking: true,
    lineage: {
      parentThreadId: worker.id,
      rootThreadId: worker.id,
      relationshipToParent: "subagent",
    },
  });
  const grandchild = makeThreadFixture({
    id: ThreadId.make("launch"),
    title: "Deploy",
    remoteWorking: true,
    launchedByThreadId: child.id,
  });
  expect(selectWorkingBotThreads([worker, child, grandchild], new Set([bot.id]))).toEqual([
    {
      thread: worker,
      updatedAt: worker.updatedAt,
      botId: bot.id,
      activeChildCount: 2,
      working: true,
      issue: null,
      activeChildTitles: ["Prepare", "Deploy"],
    },
  ]);
});

it("counts a direct remote delegate only once when included in the worker total", () => {
  const worker = makeThreadFixture({ botId: bot.id, runtime: null, runningSubagentCount: 1 });
  const child = makeThreadFixture({
    environmentId: EnvironmentId.make("peer"),
    title: "Check deployment",
    remoteWorking: true,
    delegatedFrom: {
      environmentId: worker.environmentId,
      threadId: worker.id,
      title: worker.title,
    },
  });
  expect(selectWorkingBotThreads([child, worker], new Set([bot.id]))).toMatchObject([
    { activeChildCount: 1, activeChildTitles: [child.title] },
  ]);
  // Older servers omitted both the remote target and the list of counted children.
  const legacy = presentThreadShell(worker.environmentId, {
    ...worker.source,
    botId: bot.id,
    ...waitingOnAgent(child.id, child.environmentId),
    runningSubagentChildren: undefined,
    pendingBackgroundTasks: [{ kind: "subagent", taskId: "delegate" }],
  });
  expect(selectWorkingBotThreads([child, legacy], new Set([bot.id]))).toMatchObject([
    { working: true, activeChildCount: 1, activeChildTitles: [child.title] },
  ]);
});

it("breaks activity ties by environment and then thread ID", () => {
  const worker = (env: string, id: string) =>
    makeThreadFixture({
      botId: bot.id,
      remoteWorking: true,
      environmentId: EnvironmentId.make(env),
      id: ThreadId.make(id),
    });
  const a = worker("local", "a"),
    b = worker("local", "b"),
    peer = worker("peer", "a");
  expect(selectWorkingBotThreads([peer, b, a], new Set([bot.id])).map((row) => row.thread)).toEqual(
    [a, b, peer],
  );
});

const question = {
  id: RuntimeRequestId.make("async-question"),
  kind: "user_input" as const,
  blocking: false,
  createdAt: DateTime.makeUnsafe("2026-01-01T09:00:00Z"),
};

it("keeps a failed bot and its quota-paused remote work visible only under the bot", () => {
  const { environmentId, source } = makeThreadFixture();
  const reset = "2099-01-01T12:00:00.000Z";
  const activity = waitingOnAgent();
  const limited = {
    ...source,
    status: "failed" as const,
    latestRunId: activity.latestRunId,
    lastErrorClass: "usage_limit" as const,
    usageLimitResetAt: reset,
    snoozedAt: source.updatedAt,
    snoozedUntil: DateTime.makeUnsafe(reset),
  };
  const worker = presentThreadShell(environmentId, {
    ...limited,
    botId: bot.id,
    runningSubagentCount: 1,
  });
  const child = presentThreadShell(EnvironmentId.make("peer"), {
    ...limited,
    delegatedFrom: { environmentId, threadId: worker.id, title: worker.title },
  });
  const ids = new Set([bot.id]);
  expect(hideBotWorkerThreads([child, worker])).toEqual([]);
  const stopped = {
    ...limited,
    botId: bot.id,
    limitRecovery: { runId: limited.latestRunId, resetAt: reset, autoResume: true },
  };
  const asking = presentThreadShell(environmentId, { ...stopped, pendingRuntimeRequest: question });
  expect(asking.hasPendingUserInput).toBe(true);
  for (const paused of [
    asking,
    presentThreadShell(environmentId, stopped),
    presentThreadShell(environmentId, stopped, "approval"),
    { ...presentThreadShell(environmentId, stopped), pendingGuestMessageCount: 1 },
  ]) {
    expect(selectWorkingBotThreads([paused], ids)).toMatchObject([
      { working: false, issue: { kind: "limited", resetAt: reset } },
    ]);
  }
  const native = presentThreadShell(environmentId, {
    ...asking.source,
    ...activity,
    status: "failed",
  });
  expect(selectWorkingBotThreads([native], ids)).toMatchObject([
    { working: true, activeChildCount: 1, issue: { kind: "limited", resetAt: reset } },
  ]);
  expect(selectWorkingBotThreads([child, worker], ids)).toMatchObject([
    {
      thread: worker,
      working: false,
      issue: { kind: "limited", thread: worker },
      activeChildCount: 0,
    },
  ]);
  const live = presentThreadShell(environmentId, { ...worker.source, status: "running" });
  expect(selectWorkingBotThreads([live, child], ids)).toMatchObject([
    { working: true, issue: { kind: "limited", thread: child }, activeChildCount: 0 },
  ]);
  const sibling = presentThreadShell(EnvironmentId.make("other"), {
    ...child.source,
    status: "running",
    title: "Verify",
  });
  expect(selectWorkingBotThreads([worker, child, sibling], ids)).toMatchObject([
    {
      working: true,
      issue: { kind: "limited" },
      activeChildCount: 1,
      activeChildTitles: ["Verify"],
    },
  ]);
  const waiting = presentThreadShell(environmentId, {
    ...live.source,
    pendingRuntimeRequest: question,
  });
  expect(selectWorkingBotThreads([waiting], ids)).toEqual([]);
  expect(selectWorkingBotThreads([live], ids)).toMatchObject([{ working: true, issue: null }]);
  const failed = presentThreadShell(environmentId, {
    ...worker.source,
    runningSubagentCount: 0,
    snoozedUntil: null,
    usageLimitResetAt: null,
    lastErrorClass: "provider_error",
    pendingRuntimeRequest: question,
  });
  expect(selectWorkingBotThreads([failed], ids)).toMatchObject([
    { working: false, issue: { kind: "failed" } },
  ]);
  for (const inactive of [
    presentThreadShell(environmentId, { ...worker.source, status: "completed" }),
    { ...worker, settledOverride: "settled" as const },
    { ...worker, archivedAt: worker.updatedAt },
  ]) {
    expect(selectWorkingBotThreads([inactive], ids)).toEqual([]);
  }
});

it("drops a remote failure resolved by a later successful bot run, even after a rename", () => {
  const { environmentId, source } = makeThreadFixture();
  const worker = presentThreadShell(environmentId, {
    ...source,
    botId: bot.id,
    status: "completed",
    latestRunId: RunId.make("replacement"),
    latestRunStartedAt: DateTime.makeUnsafe("2026-01-01T10:00:00Z"),
    latestRunCompletedAt: DateTime.makeUnsafe("2026-01-01T10:30:00Z"),
  });
  const peer = EnvironmentId.make("peer");
  const failed = presentThreadShell(peer, {
    ...source,
    id: ThreadId.make("old"),
    status: "failed",
    latestRunId: RunId.make("first-attempt"),
    latestRunCompletedAt: DateTime.makeUnsafe("2026-01-01T09:00:00Z"),
    updatedAt: DateTime.makeUnsafe("2026-01-01T12:00:00Z"),
    delegatedFrom: { environmentId, threadId: worker.id, title: worker.title },
  });
  const ids = new Set([bot.id]);
  expect(selectWorkingBotThreads([failed, worker], ids)).toEqual([]);
  const launched = presentThreadShell(environmentId, {
    ...failed.source,
    delegatedFrom: undefined,
    launchedByThreadId: worker.id,
  });
  expect(selectWorkingBotThreads([worker, launched], ids)).toEqual([]);
  const topic = presentThreadShell(environmentId, { ...launched.source, botId: bot.id });
  expect(selectWorkingBotThreads([worker, topic], ids)).toMatchObject([
    { thread: topic, issue: { kind: "failed", thread: topic } },
  ]);
  const newer = presentThreadShell(peer, {
    ...failed.source,
    id: ThreadId.make("new"),
    latestRunCompletedAt: DateTime.makeUnsafe("2026-01-01T11:00:00Z"),
    updatedAt: DateTime.makeUnsafe("2026-01-01T11:00:00Z"),
  });
  expect(selectWorkingBotThreads([worker, failed, newer], ids)).toMatchObject([
    { issue: { kind: "failed", thread: newer } },
  ]);
  const paused = presentThreadShell(peer, {
    ...failed.source,
    lastErrorClass: "usage_limit",
    usageLimitResetAt: "2099-01-01T12:00:00Z",
    snoozedAt: failed.source.latestRunCompletedAt,
    snoozedUntil: DateTime.makeUnsafe("2099-01-01T12:00:00Z"),
  });
  const reset = Date.parse(paused.snoozedUntil!);
  expect(selectWorkingBotThreads([worker, paused], ids, reset - 1)).toMatchObject([
    { issue: { kind: "limited", thread: paused }, working: false },
  ]);
  expect(selectWorkingBotThreads([worker, paused], ids, reset)).toEqual([]);
  const busy = { ...worker, remoteWorking: true, runningSubagentCount: 1 };
  expect(selectWorkingBotThreads([busy, failed], ids)).toMatchObject([
    { working: true, issue: null, activeChildCount: 1 },
  ]);
});

it("keeps live and paused launches under a settled worker without reviving its own error", () => {
  const worker = makeThreadFixture({ botId: bot.id, settledOverride: "settled" });
  const launched = makeThreadFixture({
    id: ThreadId.make("launched"),
    launchedByThreadId: worker.id,
    remoteWorking: true,
  });
  const ids = new Set([bot.id]);
  expect(hideBotWorkerThreads([worker, launched])).toEqual([]);
  expect(selectWorkingBotThreads([worker, launched], ids)).toMatchObject([
    { working: true, activeChildCount: 1, issue: null },
  ]);
  const parked = { ...launched, remoteWorking: false, delegateQuotaPaused: true };
  expect(selectWorkingBotThreads([worker, parked], ids)).toMatchObject([
    { working: false, activeChildCount: 0, issue: { kind: "limited", thread: parked } },
  ]);
});

function waitingOnAgent(childThreadId?: ThreadId, peer?: EnvironmentId) {
  const latestRun = { id: RunId.make("parent"), status: "completed" as const, ordinal: 1 };
  const input = {
    latestRun,
    providerThreads: [],
    turnItems: [
      {
        id: childThreadId ? "delegate" : "native",
        runId: latestRun.id,
        title: null,
        type: "subagent" as const,
        status: "running" as const,
        origin: childThreadId ? "app_owned" : "provider_native",
        childThreadId: peer ? null : (childThreadId ?? null),
        ...(peer &&
          childThreadId && { remoteChild: { environmentId: peer, threadId: childThreadId } }),
      },
    ],
  };
  const { count, children } = deriveRunningSubagents(input);
  return {
    latestRunId: latestRun.id,
    status: latestRun.status,
    pendingBackgroundTasks: derivePendingBackgroundWork(input),
    runningSubagentCount: count,
    runningSubagentChildren: children,
  };
}

it("keeps a native agent working alongside a failed remote delegate", () => {
  const { environmentId, source } = makeThreadFixture();
  const worker = presentThreadShell(environmentId, {
    ...source,
    botId: bot.id,
    ...waitingOnAgent(),
  });
  const failed = presentThreadShell(EnvironmentId.make("peer"), {
    ...source,
    status: "failed",
    latestRunId: RunId.make("failed"),
    delegatedFrom: { environmentId, threadId: worker.id, title: worker.title },
  });
  expect(selectWorkingBotThreads([failed, worker], new Set([bot.id]))).toMatchObject([
    { working: true, activeChildCount: 1, issue: { kind: "failed", thread: failed } },
  ]);
  const delegate = waitingOnAgent(failed.id, failed.environmentId);
  const mixed = presentThreadShell(environmentId, {
    ...worker.source,
    pendingBackgroundTasks: [...delegate.pendingBackgroundTasks, ...worker.pendingBackgroundTasks],
  });
  expect(selectWorkingBotThreads([failed, mixed], new Set([bot.id]))).toMatchObject([
    { working: true, activeChildCount: 1, issue: { kind: "failed", thread: failed } },
  ]);
  const onlyDelivery = presentThreadShell(environmentId, {
    ...worker.source,
    pendingBackgroundTasks: delegate.pendingBackgroundTasks,
    runningSubagentCount: 0,
    runningSubagentChildren: undefined,
  });
  expect(selectWorkingBotThreads([onlyDelivery, failed], new Set([bot.id]))).toMatchObject([
    { working: false, activeChildCount: 0, issue: { kind: "failed", thread: failed } },
  ]);
  const parked = presentThreadShell(failed.environmentId, {
    ...failed.source,
    status: "starting",
    delegateQuotaPaused: true,
  });
  expect(selectWorkingBotThreads([parked, worker], new Set([bot.id]))).toMatchObject([
    { working: true, activeChildCount: 1, issue: { kind: "limited", thread: parked } },
  ]);
  // v1.6.8 pending work kept the task and turn-item IDs but discarded the linked target.
  const legacyTask = {
    kind: "subagent" as const,
    runId: worker.source.latestRunId!,
    taskId: "node:delegated-task:request",
    nativeItemId: "turn-item:delegated-task:request",
  };
  const legacy = (tasks: typeof worker.pendingBackgroundTasks) =>
    presentThreadShell(environmentId, {
      ...worker.source,
      pendingBackgroundTasks: tasks,
      runningSubagentCount: tasks.length,
      runningSubagentChildren: undefined,
    });
  const old = legacy([legacyTask]);
  const asking = presentThreadShell(parked.environmentId, {
    ...parked.source,
    pendingRuntimeRequest: question,
  });
  for (const child of [parked, asking, { ...parked, connectionPhase: "offline" as const }]) {
    expect(selectWorkingBotThreads([old, child], new Set([bot.id]))).toMatchObject([
      { working: false, activeChildCount: 0, issue: { kind: "limited", thread: child } },
    ]);
  }
  const oldMixed = legacy([legacyTask, ...worker.pendingBackgroundTasks]);
  for (const other of [
    legacy(worker.pendingBackgroundTasks),
    oldMixed,
    legacy([{ ...legacyTask, runId: RunId.make("previous") }]),
  ]) {
    expect(selectWorkingBotThreads([other, parked], new Set([bot.id]))).toMatchObject([
      { working: true, activeChildCount: 1, issue: { kind: "limited" } },
    ]);
  }
  const waiting = presentThreadShell(environmentId, { ...worker.source, ...delegate });
  expect(selectWorkingBotThreads([parked, waiting], new Set([bot.id]))).toMatchObject([
    { working: false, activeChildCount: 0, issue: { kind: "limited", thread: parked } },
  ]);
  const both = presentThreadShell(environmentId, {
    ...mixed.source,
    runningSubagentCount: 2,
    runningSubagentChildren: delegate.runningSubagentChildren,
  });
  const resetAt = "2099-01-01T10:00:00Z";
  const ids = new Set([bot.id]);
  for (const autoResume of [false, true]) {
    const limited = presentThreadShell(failed.environmentId, {
      ...failed.source,
      lastErrorClass: "usage_limit",
      usageLimitResetAt: resetAt,
      snoozedUntil: DateTime.makeUnsafe(resetAt),
      limitRecovery: { runId: failed.latestRun!.runId, autoResume, resetAt },
    });
    for (const [parent, count] of [
      [onlyDelivery, 0],
      [mixed, 1],
      [waiting, 0],
      [both, 1],
    ] as const) {
      expect(selectWorkingBotThreads([parent, limited], ids)).toMatchObject([
        { working: count > 0, activeChildCount: count, issue: { kind: "limited", resetAt } },
      ]);
    }
  }
  const live = presentThreadShell(failed.environmentId, { ...failed.source, status: "running" });
  expect(selectWorkingBotThreads([old, live], ids)).toMatchObject([
    { working: true, activeChildCount: 1, issue: null },
  ]);
  expect(selectWorkingBotThreads([oldMixed, live], ids)).toMatchObject([
    { working: true, activeChildCount: 2, issue: null },
  ]);
  expect(selectWorkingBotThreads([both, live], ids)).toMatchObject([
    { working: true, activeChildCount: 2, issue: null },
  ]);
  const workflow = presentThreadShell(environmentId, {
    ...waiting.source,
    runningSubagentCount: 3,
    distinctRunningSubagentCount: 1,
  });
  expect(selectWorkingBotThreads([workflow, live], ids)).toMatchObject([
    { working: true, activeChildCount: 1, issue: null },
  ]);
});

it("keeps a future reset over a later untimed sibling and clears it on resume", () => {
  const worker = makeThreadFixture({ botId: bot.id, runtime: null });
  const ids = new Set([bot.id]);
  const reset = "2099-01-01T10:00:00Z";
  const parked = presentThreadShell(EnvironmentId.make("peer"), {
    ...worker.source,
    id: ThreadId.make("parked"),
    latestRunId: RunId.make("newer"),
    latestRunRequestedAt: DateTime.makeUnsafe("2026-01-01T10:01:00Z"),
    delegatedFrom: {
      environmentId: worker.environmentId,
      threadId: worker.id,
      title: worker.title,
    },
    status: "starting",
    delegateQuotaPaused: true,
  });
  const failed = presentThreadShell(parked.environmentId, {
    ...parked.source,
    id: ThreadId.make("failed"),
    latestRunId: RunId.make("earlier"),
    latestRunCompletedAt: DateTime.makeUnsafe("2026-01-01T10:00:00Z"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: reset,
    delegateQuotaPaused: false,
  });
  for (const children of [
    [failed, parked],
    [parked, failed],
  ]) {
    expect(selectWorkingBotThreads([worker, ...children], ids)).toMatchObject([
      { issue: { thread: failed, resetAt: reset } },
    ]);
  }
  for (const [live, at] of [
    ["blocked", "2099-01-02T01:00:00Z"],
    ["blocked", "2099-01-01T04:00:00Z"],
    ["cleared", "2026-01-01T10:01:00Z"],
  ] as const) {
    const changed = presentThreadShell(failed.environmentId, {
      ...failed.source,
      limitRecovery: { runId: failed.source.latestRunId!, resetAt: at, autoResume: false, live },
    });
    expect(
      selectWorkingBotThreads([worker, changed], ids, Date.parse("2026-01-01T11:00:00Z"))[0]?.issue
        ?.resetAt,
    ).toBe(live === "cleared" ? null : at);
  }
  const resumed = presentThreadShell(failed.environmentId, { ...failed.source, status: "running" });
  expect(selectWorkingBotThreads([worker, parked, resumed], ids)).toMatchObject([
    { working: true, issue: { thread: parked, resetAt: null } },
  ]);
});

it("counts the work behind idle and blocking waits at each level", () => {
  const { environmentId, source } = makeThreadFixture();
  const id = ThreadId.make("held");
  const worker = presentThreadShell(environmentId, {
    ...source,
    botId: bot.id,
    ...waitingOnAgent(id),
  });
  const runId = RunId.make("held-run");
  const child = presentThreadShell(environmentId, {
    ...source,
    id,
    latestRunId: runId,
    status: "failed",
    lastErrorClass: "usage_limit",
    limitRecovery: { runId, autoResume: true, resetAt: "2099-01-01T10:00:00Z" },
    lineage: {
      parentThreadId: worker.id,
      rootThreadId: worker.id,
      relationshipToParent: "subagent",
    },
  });
  const ids = new Set([bot.id]);
  expect(selectWorkingBotThreads([worker, child], ids)).toMatchObject([
    { working: false, activeChildCount: 0, issue: { kind: "limited", thread: child } },
  ]);
  const mixed = presentThreadShell(environmentId, {
    ...worker.source,
    pendingBackgroundTasks: [
      ...worker.pendingBackgroundTasks,
      { kind: "command", taskId: "build", awaited: true },
    ],
  });
  expect(selectWorkingBotThreads([mixed, child], ids)).toMatchObject([
    { working: true, activeChildCount: 0, issue: { kind: "limited", thread: child } },
  ]);
  const middle = presentThreadShell(environmentId, {
    ...source,
    id: ThreadId.make("middle"),
    lineage: child.source.lineage,
    ...waitingOnAgent(id),
  });
  const nested = presentThreadShell(environmentId, {
    ...child.source,
    lineage: { ...child.source.lineage, parentThreadId: middle.id },
  });
  const parent = presentThreadShell(environmentId, {
    ...worker.source,
    ...waitingOnAgent(middle.id),
  });
  expect(selectWorkingBotThreads([middle, parent, nested], ids)).toMatchObject([
    {
      working: false,
      activeChildCount: 0,
      activeChildTitles: [],
      issue: { kind: "limited", thread: nested },
    },
  ]);
  const peer = EnvironmentId.make("linked");
  const waiting = presentThreadShell(environmentId, {
    ...middle.source,
    ...waitingOnAgent(id, peer),
  });
  const reset = "2099-01-01T10:00:00Z";
  const parked = presentThreadShell(peer, {
    ...source,
    id,
    latestRunId: runId,
    status: "starting",
    delegateQuotaPaused: true,
    delegateQuotaResetAt: reset,
    delegatedFrom: { environmentId, threadId: waiting.id, title: waiting.title },
  });
  expect(hideBotWorkerThreads([parked, parent, waiting])).toEqual([]);
  expect(selectWorkingBotThreads([parked, parent, waiting], ids)).toMatchObject([
    { working: false, activeChildCount: 0, issue: { thread: parked, resetAt: reset } },
  ]);
  // delegate_task(mode=wait) keeps its counted children but suppresses the pending list.
  const blocked = (thread: typeof worker) =>
    presentThreadShell(environmentId, {
      ...thread.source,
      status: "running",
      activeRunId: thread.source.latestRunId,
      blockedOnThreadWait: true,
      pendingBackgroundTasks: [],
    });
  const blockedRoot = blocked(worker);
  expect(selectWorkingBotThreads([blockedRoot, child], ids)).toMatchObject([
    { working: false, activeChildCount: 0, issue: { thread: child } },
  ]);
  const lone = presentThreadShell(environmentId, {
    ...blockedRoot.source,
    runningSubagentCount: 0,
    runningSubagentChildren: undefined,
  });
  expect(selectWorkingBotThreads([lone], ids)).toMatchObject([
    { working: true, activeChildCount: 0 },
  ]);
  const blockedMiddle = blocked(waiting);
  const resumed = presentThreadShell(peer, {
    ...parked.source,
    status: "running",
    delegateQuotaPaused: false,
    title: "Verify",
  });
  expect(selectWorkingBotThreads([parked, blockedMiddle, parent], ids)).toMatchObject([
    { working: false, activeChildCount: 0, issue: { thread: parked, resetAt: reset } },
  ]);
  expect(selectWorkingBotThreads([parent, blockedMiddle, resumed], ids)).toMatchObject([
    { working: true, activeChildCount: 1, activeChildTitles: ["Verify"], issue: null },
  ]);
  const withNative = presentThreadShell(environmentId, {
    ...blockedMiddle.source,
    runningSubagentCount: 2,
  });
  expect(selectWorkingBotThreads([withNative, parked, parent], ids)).toMatchObject([
    { working: true, activeChildCount: 1, issue: { thread: parked } },
  ]);
  expect(selectWorkingBotThreads([withNative, resumed, parent], ids)).toMatchObject([
    { working: true, activeChildCount: 2, activeChildTitles: ["Verify"], issue: null },
  ]);
  const unrelated = presentThreadShell(EnvironmentId.make("elsewhere"), parked.source);
  expect(selectWorkingBotThreads([unrelated, parent, waiting], ids)).toMatchObject([
    { working: true, activeChildCount: 1 },
  ]);
});

it("keeps a nested failed delivery only along the current chain of waits", () => {
  const { environmentId, source } = makeThreadFixture();
  const peer = EnvironmentId.make("linked");
  const middleId = ThreadId.make("middle");
  const leafId = ThreadId.make("leaf");
  const root = presentThreadShell(environmentId, {
    ...source,
    botId: bot.id,
    ...waitingOnAgent(middleId),
    latestRunCompletedAt: DateTime.makeUnsafe("2026-01-01T10:00:00Z"),
  });
  const middle = presentThreadShell(environmentId, {
    ...source,
    id: middleId,
    lineage: { parentThreadId: root.id, rootThreadId: root.id, relationshipToParent: "subagent" },
    ...waitingOnAgent(leafId, peer),
    runningSubagentCount: 0,
    runningSubagentChildren: undefined,
  });
  const resetAt = "2099-01-01T12:00:00Z";
  const failed = presentThreadShell(peer, {
    ...source,
    id: leafId,
    delegatedFrom: { environmentId, threadId: middle.id, title: middle.title },
    status: "failed",
    latestRunId: RunId.make("failed"),
    latestRunCompletedAt: DateTime.makeUnsafe("2026-01-01T09:00:00Z"),
    lastErrorClass: "usage_limit",
    usageLimitResetAt: resetAt,
  });
  const ids = new Set([bot.id]);
  expect(selectWorkingBotThreads([failed, root, middle], ids)).toMatchObject([
    {
      working: false,
      activeChildCount: 0,
      activeChildTitles: [],
      issue: { thread: failed, resetAt },
    },
  ]);
  const native = waitingOnAgent();
  const failedWithNative = presentThreadShell(peer, {
    ...failed.source,
    ...native,
    status: "failed",
    pendingRuntimeRequest: question,
  });
  expect(selectWorkingBotThreads([failedWithNative, root, middle], ids)).toMatchObject([
    { working: true, activeChildCount: 1, issue: { thread: failedWithNative, resetAt } },
  ]);
  const mixed = presentThreadShell(environmentId, {
    ...middle.source,
    ...native,
    pendingBackgroundTasks: [...middle.pendingBackgroundTasks, ...native.pendingBackgroundTasks],
  });
  expect(selectWorkingBotThreads([root, mixed, failed], ids)).toMatchObject([
    { working: true, activeChildCount: 1, issue: { thread: failed, resetAt } },
  ]);
  const newer = (thread: typeof middle) =>
    presentThreadShell(environmentId, { ...thread.source, latestRunId: RunId.make("newer") });
  expect(selectWorkingBotThreads([root, newer(middle), failed], ids)).toEqual([]);
  expect(selectWorkingBotThreads([newer(root), middle, failed], ids)).toEqual([]);
  expect(selectWorkingBotThreads([newer(root), middle, failedWithNative], ids)).toMatchObject([
    { working: true, activeChildCount: 1, issue: null },
  ]);
});

it("collects working bot project keys from both bot repo matches and worker thread projects", () => {
  const studio = projectGroups[0]!;
  const matchedBot = { ...bot, id: "matched", projectRepo: "/work/studio" };
  const unassignedBot = { ...bot, id: "free", projectRepo: null };
  const failedBot = { ...bot, id: "failed", projectRepo: "/work/studio" };
  const runningWorker = makeThreadFixture({
    id: ThreadId.make("running"),
    environmentId: EnvironmentId.make("local"),
    projectId: ProjectId.make("other"),
    botId: matchedBot.id,
    remoteWorking: true,
  });
  const unassignedWorker = makeThreadFixture({
    id: ThreadId.make("free-worker"),
    environmentId: EnvironmentId.make("local"),
    projectId: ProjectId.make("studio-id"),
    botId: unassignedBot.id,
    remoteWorking: true,
  });
  const failedWorker = makeThreadFixture({
    id: ThreadId.make("failed-worker"),
    environmentId: EnvironmentId.make("local"),
    projectId: ProjectId.make("studio-id"),
    botId: failedBot.id,
    runtime: {
      status: "failed",
      activeRunId: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: null,
      lastError: "boom",
      lastErrorClass: "unknown",
      lastErrorCode: null,
      usageLimitResetAt: null,
      updatedAt: "2026-01-01T00:00:00Z",
    },
  });
  const workingOnlyMatched = selectWorkingBotThreads([runningWorker], new Set([matchedBot.id]));
  expect([
    ...collectWorkingBotProjectKeys(workingOnlyMatched, [matchedBot], projectGroups),
  ]).toEqual([studio.projectKey]);

  const workingByThreadProject = selectWorkingBotThreads(
    [unassignedWorker],
    new Set([unassignedBot.id]),
  );
  expect([
    ...collectWorkingBotProjectKeys(workingByThreadProject, [unassignedBot], projectGroups),
  ]).toEqual([studio.projectKey]);

  const failedOnly = selectWorkingBotThreads([failedWorker], new Set([failedBot.id]));
  expect([...collectWorkingBotProjectKeys(failedOnly, [failedBot], projectGroups)]).toEqual([]);
});
