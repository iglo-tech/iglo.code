import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import type { BotRecord, BotCardRecord } from "@t3tools/contracts/bots";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";

export function matchBotProjectKey(
  bot: BotRecord,
  projectGroups: readonly SidebarProjectSnapshot[],
): string | null {
  const repo = bot.projectRepo?.trim().toLowerCase();
  if (!repo) return null;
  const matches = (key: string | undefined) => {
    const normalized = key?.toLowerCase();
    return normalized === repo || normalized?.endsWith("/" + repo);
  };
  return (
    projectGroups.find(
      (group) =>
        matches(group.projectKey) ||
        group.memberProjects.some(
          (member) =>
            matches(member.repositoryIdentity?.canonicalKey) ||
            member.id.toLowerCase() === repo ||
            member.workspaceRoot?.toLowerCase() === repo ||
            ("cwd" in member &&
              typeof member.cwd === "string" &&
              member.cwd.toLowerCase() === repo),
        ),
    )?.projectKey ?? null
  );
}

export function partitionSidebarBots(input: {
  bots: readonly BotRecord[];
  projectGroups: readonly SidebarProjectSnapshot[];
  scopedProjectGroupKeys: ReadonlySet<string> | null;
  attentionScope: boolean;
  botsScope: boolean;
  searchQuery: string;
  openByBotId?: ReadonlyMap<string, readonly BotCardRecord[]>;
  activeBotId: string | null;
}): {
  visibleBots: readonly BotRecord[];
  botsByProjectKey: ReadonlyMap<string, readonly BotRecord[]>;
  unassignedBots: readonly BotRecord[];
  projectDisplayNameByBotId: ReadonlyMap<string, string>;
} {
  const visibleBots: BotRecord[] = [];
  const botsByProjectKey = new Map<string, BotRecord[]>();
  const unassignedBots: BotRecord[] = [];
  const projectDisplayNameByBotId = new Map<string, string>();
  const query = input.searchQuery.trim().toLowerCase();
  const bots = input.bots
    .filter((bot) => !bot.archived)
    .sort(
      (a, b) => (b.openCardCount ?? 0) - (a.openCardCount ?? 0) || a.name.localeCompare(b.name),
    );
  for (const bot of bots) {
    const key = matchBotProjectKey(bot, input.projectGroups);
    const name =
      key === null
        ? undefined
        : input.projectGroups.find((group) => group.projectKey === key)?.displayName;
    if (
      query &&
      !(
        input.botsScope &&
        input.openByBotId?.get(bot.id)?.some((card) => card.title.toLowerCase().includes(query))
      ) &&
      ![bot.name, bot.slug, bot.projectRepo, name].some((value) =>
        value?.toLowerCase().includes(query),
      )
    )
      continue;
    if (!input.botsScope) {
      if (input.attentionScope) {
        if ((bot.openCardCount ?? 0) <= 0 && bot.id !== input.activeBotId) continue;
      } else if (
        input.scopedProjectGroupKeys &&
        (key === null || !input.scopedProjectGroupKeys.has(key))
      )
        continue;
    }
    visibleBots.push(bot);
    if (key === null) {
      unassignedBots.push(bot);
    } else {
      const group = botsByProjectKey.get(key);
      if (group) group.push(bot);
      else botsByProjectKey.set(key, [bot]);
      if (name !== undefined) projectDisplayNameByBotId.set(bot.id, name);
    }
  }
  return { visibleBots, botsByProjectKey, unassignedBots, projectDisplayNameByBotId };
}

type WorkerLink = {
  environmentId: string;
  id: string;
  botId?: string | undefined;
  launchedByThreadId?: string | undefined;
  lineage?: { parentThreadId: string | null } | null | undefined;
  delegatedFrom?: { environmentId?: string; threadId: string } | null | undefined;
};
const key = (env: string, id: string) => env + "\0" + id;
const threadKey = (thread: WorkerLink) => key(thread.environmentId, thread.id);

function workerRoots<T extends WorkerLink>(threads: readonly T[]) {
  const roots = new Map<string, T>();
  for (const t of threads) if (t.botId !== undefined) roots.set(threadKey(t), t);
  let changed = roots.size > 0;
  while (changed) {
    changed = false;
    for (const t of threads) {
      const id = threadKey(t);
      if (roots.has(id)) continue;
      const root =
        (t.delegatedFrom &&
          roots.get(
            key(t.delegatedFrom.environmentId ?? t.environmentId, t.delegatedFrom.threadId),
          )) ||
        (t.launchedByThreadId && roots.get(key(t.environmentId, t.launchedByThreadId))) ||
        (t.lineage?.parentThreadId && roots.get(key(t.environmentId, t.lineage.parentThreadId)));
      if (root) {
        roots.set(id, root);
        changed = true;
      }
    }
  }
  return roots;
}

export function hideBotWorkerThreads<T extends WorkerLink>(threads: readonly T[]): T[] {
  const roots = workerRoots(threads);
  return threads.filter((t) => !roots.has(threadKey(t)));
}

export type WorkerIssue = { kind: "limited" | "failed"; thread: EnvironmentThreadShell };

function isRemoved(thread: EnvironmentThreadShell) {
  return thread.archivedAt != null || thread.deletedAt != null;
}

function runTime(thread: EnvironmentThreadShell) {
  const run = thread.latestRun;
  return Date.parse(run?.completedAt ?? run?.startedAt ?? run?.requestedAt ?? "");
}

function supersededFailure(
  root: EnvironmentThreadShell,
  child: EnvironmentThreadShell,
  nowMs: number,
) {
  if (root.latestRun?.status !== "completed" || child.latestRun?.status !== "failed") return false;
  if (
    child.delegateQuotaPaused ||
    Date.parse(child.snoozedUntil ?? "") > nowMs ||
    (child.limitRecovery?.autoResume && child.limitRecovery.runId === child.latestRun.runId)
  )
    return false;
  return (
    runTime(child) < runTime(root) &&
    !root.pendingBackgroundTasks.some(
      (task) => task.kind === "subagent" && task.childThreadId === child.id,
    )
  );
}

export function selectWorkingBotThreads(
  threads: readonly EnvironmentThreadShell[],
  botIds: ReadonlySet<string>,
  nowMs = Date.now(),
) {
  const roots = workerRoots(threads);
  const groups = new Map<
    EnvironmentThreadShell,
    {
      botId: string;
      updatedAt: string;
      working: boolean;
      issue: WorkerIssue | null;
      activeChildTitles: string[];
      direct: number;
    }
  >();
  for (const t of threads) {
    const root = roots.get(threadKey(t));
    if (
      !root?.botId ||
      !botIds.has(root.botId) ||
      isRemoved(root) ||
      isRemoved(t) ||
      t.settledOverride === "settled"
    )
      continue;
    const issue = isThreadWorking(t) ? null : resolveThreadListStatus(t);
    if (issue !== null && issue !== "limited" && issue !== "failed") continue;
    if (issue && t !== root && supersededFailure(root, t, nowMs)) continue;
    const group = groups.get(root) ?? {
      botId: root.botId,
      updatedAt: root.updatedAt,
      working: false,
      issue: null,
      activeChildTitles: new Array<string>(),
      direct: 0,
    };
    if (issue === null) {
      group.working = true;
      if (t !== root) group.activeChildTitles.push(t.title);
    } else if (
      t === root ||
      !group.issue ||
      (group.issue.thread !== root && runTime(t) > runTime(group.issue.thread))
    ) {
      group.issue = { kind: issue, thread: t };
    }
    // The provider total can include direct delegates even while parked on quota.
    if (
      t !== root &&
      ((t.environmentId === root.environmentId && t.lineage?.parentThreadId === root.id) ||
        (t.delegatedFrom != null &&
          (t.delegatedFrom.environmentId ?? t.environmentId) === root.environmentId &&
          t.delegatedFrom.threadId === root.id))
    ) {
      group.direct++;
    }
    if (t.updatedAt > group.updatedAt) group.updatedAt = t.updatedAt;
    groups.set(root, group);
  }
  return [...groups]
    .sort(
      (a, b) =>
        b[1].updatedAt.localeCompare(a[1].updatedAt) ||
        threadKey(a[0]).localeCompare(threadKey(b[0])),
    )
    .map(([thread, { direct, ...group }]) => {
      const activeChildCount =
        group.activeChildTitles.length + Math.max(0, (thread.runningSubagentCount ?? 0) - direct);
      // The shell parks a completed parent at idle while it waits on subagents, even paused ones.
      const waitingOnlyOnPaused =
        thread.runtime?.status === "idle" &&
        group.issue !== null &&
        activeChildCount === 0 &&
        !backgroundWorkHoldsCompletion(
          thread.pendingBackgroundTasks.filter((task) => task.kind !== "subagent"),
        );
      return { thread, ...group, activeChildCount, working: group.working && !waitingOnlyOnPaused };
    });
}
