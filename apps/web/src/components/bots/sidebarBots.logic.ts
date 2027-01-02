import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { plainCardText } from "./botCardText";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { threadLimitNoticeResetAt } from "@t3tools/client-runtime/state/thread-execution";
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
  snoozedCards?: readonly BotCardRecord[];
  selectedCardId?: string | undefined;
}): {
  visibleBots: readonly BotRecord[];
  snoozedBotCards: readonly BotCardRecord[];
  botsByProjectKey: ReadonlyMap<string, readonly BotRecord[]>;
  unassignedBots: readonly BotRecord[];
  projectDisplayNameByBotId: ReadonlyMap<string, string>;
} {
  const visibleBots: BotRecord[] = [];
  const scopedBots = new Set<string>();
  const matchingBots = new Set<string>();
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
    if (!input.botsScope) {
      if (input.attentionScope) {
        if ((bot.openCardCount ?? 0) <= 0 && bot.id !== input.activeBotId) continue;
      } else if (
        input.scopedProjectGroupKeys &&
        (key === null || !input.scopedProjectGroupKeys.has(key))
      )
        continue;
    }
    scopedBots.add(bot.id);
    if (
      !query ||
      [bot.name, bot.slug, bot.projectRepo, name].some((value) =>
        value?.toLowerCase().includes(query),
      )
    )
      matchingBots.add(bot.id);
    else if (
      !input.botsScope ||
      !input.openByBotId?.get(bot.id)?.some((card) => card.title.toLowerCase().includes(query))
    )
      continue;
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
  const snoozedBotCards = (input.snoozedCards ?? []).filter(
    (card) =>
      scopedBots.has(card.botId) &&
      (input.botsScope || !input.attentionScope || card.id === input.selectedCardId) &&
      (matchingBots.has(card.botId) || plainCardText(card.title).toLowerCase().includes(query)),
  );
  return {
    visibleBots,
    snoozedBotCards,
    botsByProjectKey,
    unassignedBots,
    projectDisplayNameByBotId,
  };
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

type WorkerNode<T> = { thread: T; root: T; parent?: WorkerNode<T> };

function workerTree<T extends WorkerLink>(threads: readonly T[]) {
  const tree = new Map<string, WorkerNode<T>>();
  for (const t of threads)
    if (t.botId !== undefined) tree.set(threadKey(t), { thread: t, root: t });
  let changed = tree.size > 0;
  while (changed) {
    changed = false;
    for (const t of threads) {
      const id = threadKey(t);
      if (tree.has(id)) continue;
      const parent =
        (t.delegatedFrom &&
          tree.get(
            key(t.delegatedFrom.environmentId ?? t.environmentId, t.delegatedFrom.threadId),
          )) ||
        (t.launchedByThreadId && tree.get(key(t.environmentId, t.launchedByThreadId))) ||
        (t.lineage?.parentThreadId && tree.get(key(t.environmentId, t.lineage.parentThreadId)));
      if (parent) {
        tree.set(id, { thread: t, root: parent.root, parent });
        changed = true;
      }
    }
  }
  return tree;
}

export function collectWorkingBotProjectKeys(
  workingThreads: ReturnType<typeof selectWorkingBotThreads>,
  bots: readonly BotRecord[],
  projectGroups: readonly SidebarProjectSnapshot[],
): ReadonlySet<string> {
  const keys = new Set<string>();
  const botById = new Map(bots.map((bot) => [bot.id, bot]));
  const projectKeyByMember = new Map<string, string>();
  for (const group of projectGroups) {
    for (const ref of group.memberProjectRefs) {
      projectKeyByMember.set(`${ref.environmentId}:${ref.projectId}`, group.projectKey);
    }
  }
  for (const row of workingThreads) {
    if (!row.working) continue;
    const bot = botById.get(row.botId);
    const matched = bot ? matchBotProjectKey(bot, projectGroups) : null;
    if (matched !== null) keys.add(matched);
    const byThread = projectKeyByMember.get(`${row.thread.environmentId}:${row.thread.projectId}`);
    if (byThread !== undefined) keys.add(byThread);
  }
  return keys;
}

export function hideBotWorkerThreads<T extends WorkerLink>(threads: readonly T[]): T[] {
  const tree = workerTree(threads);
  return threads.filter((t) => !tree.has(threadKey(t)));
}

export type WorkerIssue = {
  kind: "limited" | "failed";
  thread: EnvironmentThreadShell;
  resetAt: string | null;
};

// A message-mode question can outlive a failed run and take priority in the ordinary thread list.
function workerStatus(thread: EnvironmentThreadShell): WorkerIssue["kind"] | "working" | null {
  if (thread.delegateQuotaPaused) return "limited";
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return isThreadWorking(thread) ? "working" : null;
}

function isRemoved(thread: EnvironmentThreadShell) {
  return thread.archivedAt != null || thread.deletedAt != null;
}

function runTime(thread: EnvironmentThreadShell) {
  const run = thread.latestRun;
  return Date.parse(run?.completedAt ?? run?.startedAt ?? run?.requestedAt ?? "");
}

function workerResetAt(thread: EnvironmentThreadShell, nowMs: number) {
  const reset = thread.delegateQuotaPaused
    ? thread.source.delegateQuotaResetAt
    : threadLimitNoticeResetAt(thread, nowMs);
  return reset && Date.parse(reset) > nowMs ? reset : null;
}

function preferIssue(next: WorkerIssue, current: WorkerIssue | null, root: EnvironmentThreadShell) {
  if (!current) return true;
  if (!!next.resetAt !== !!current.resetAt) return next.resetAt !== null;
  if (next.thread === root || current.thread === root) return next.thread === root;
  const newer = runTime(next.thread) - runTime(current.thread);
  return newer ? newer > 0 : threadKey(next.thread) < threadKey(current.thread);
}

function hasQuotaHold(child: EnvironmentThreadShell, nowMs: number) {
  return (
    child.delegateQuotaPaused ||
    Date.parse(child.snoozedUntil ?? "") > nowMs ||
    (child.limitRecovery?.autoResume === true &&
      child.limitRecovery.runId === child.latestRun?.runId)
  );
}

function supersededFailure(node: WorkerNode<EnvironmentThreadShell>, nowMs: number) {
  const { root, thread: child } = node;
  if (root.latestRun?.status !== "completed" || child.latestRun?.status !== "failed") return false;
  if (hasQuotaHold(child, nowMs) || !(runTime(child) < runTime(root))) return false;
  // An older result still belongs to this run only while each parent owes the next link.
  for (let link = node; link.parent; link = link.parent) {
    const parent = link.parent.thread;
    if (
      isRemoved(parent) ||
      parent.settledOverride === "settled" ||
      !hasPendingChild(parent, link.thread)
    )
      return true;
  }
  return false;
}

function pendingChildKey(
  parent: EnvironmentThreadShell,
  task: EnvironmentThreadShell["pendingBackgroundTasks"][number],
) {
  if (task.kind !== "subagent") return null;
  if (task.childThreadId) return key(parent.environmentId, task.childThreadId);
  return task.remoteChild ? key(task.remoteChild.environmentId, task.remoteChild.threadId) : null;
}

function hasPendingChild(parent: EnvironmentThreadShell, child: EnvironmentThreadShell) {
  const id = threadKey(child);
  return parent.pendingBackgroundTasks.some(
    (task) =>
      (task.runId == null || task.runId === parent.latestRun?.runId) &&
      pendingChildKey(parent, task) === id,
  );
}

function runningChildKeys(parent: EnvironmentThreadShell) {
  return parent.source.runningSubagentChildren?.map((ref) =>
    typeof ref === "string" ? key(parent.environmentId, ref) : key(ref.environmentId, ref.threadId),
  );
}

function countedChildren(
  tree: ReadonlyMap<string, WorkerNode<EnvironmentThreadShell>>,
  nowMs: number,
) {
  const counts = new Map<EnvironmentThreadShell, Set<string>>();
  const linked = new Map<EnvironmentThreadShell, string[]>();
  for (const [id, { parent, thread }] of tree) {
    const known = runningChildKeys(thread);
    if (known) counts.set(thread, new Set(known));
    if (
      !parent ||
      !parent.thread.runningSubagentCount ||
      parent.thread.source.runningSubagentChildren ||
      isRemoved(thread) ||
      thread.settledOverride === "settled"
    )
      continue;
    const status = workerStatus(thread);
    const live = status === "working";
    if (!live && !(status === "limited" && hasQuotaHold(thread, nowMs))) continue;
    if (legacyDirectChild(parent.thread, thread, live)) {
      const direct = counts.get(parent.thread) ?? new Set<string>();
      direct.add(id);
      counts.set(parent.thread, direct);
    }
    if (!thread.delegatedFrom) continue;
    const children = linked.get(parent.thread) ?? [];
    children.push(id);
    linked.set(parent.thread, children);
  }
  // v1.6.8 dropped the remote target but kept the allocator's paired task and turn-item IDs.
  // Match only a whole set of linked delegates so anonymous native slots stay independent.
  for (const [parent, children] of linked) {
    const agents = parent.pendingBackgroundTasks.filter((task) => task.kind === "subagent");
    if (agents.length !== parent.runningSubagentCount) continue;
    const delegates = agents.filter(
      (task) =>
        task.runId === parent.latestRun?.runId &&
        pendingChildKey(parent, task) === null &&
        task.taskId.startsWith("node:delegated-task:") &&
        task.nativeItemId === "turn-item:" + task.taskId.slice("node:".length),
    );
    if (delegates.length === children.length) {
      for (const task of agents) {
        const id = pendingChildKey(parent, task);
        if (id) children.push(id);
      }
      counts.set(parent, new Set(children));
    }
  }
  return counts;
}

// Older shells have only the pending list, or just a count during an active run.
function legacyDirectChild(
  parent: EnvironmentThreadShell,
  child: EnvironmentThreadShell,
  live: boolean,
) {
  const agents = parent.pendingBackgroundTasks.filter((task) => task.kind === "subagent");
  if (agents.length) {
    if (hasPendingChild(parent, child)) return true;
    if (!live || !agents.some((task) => pendingChildKey(parent, task) === null)) return false;
  }
  if (!live && parent.blockedOnThreadWait) return false;
  if (child.delegatedFrom) {
    return (
      (child.delegatedFrom.environmentId ?? child.environmentId) === parent.environmentId &&
      child.delegatedFrom.threadId === parent.id
    );
  }
  return (
    child.environmentId === parent.environmentId && child.lineage?.parentThreadId === parent.id
  );
}

// A waiting parent represents its agents. Count their shells or the remaining projected
// activity instead of adding the parent again. A lone thread_wait still has its own row.
function waitsOnlyForAgents(thread: EnvironmentThreadShell) {
  const waiting =
    (thread.blockedOnThreadWait && (thread.runningSubagentCount ?? 0) > 0) ||
    (thread.runtime?.status === "idle" &&
      thread.pendingBackgroundTasks.some((task) => task.kind === "subagent"));
  return (
    waiting &&
    !backgroundWorkHoldsCompletion(
      thread.pendingBackgroundTasks.filter((task) => task.kind !== "subagent"),
    )
  );
}

export function selectWorkingBotThreads(
  threads: readonly EnvironmentThreadShell[],
  botIds: ReadonlySet<string>,
  nowMs = Date.now(),
  openThreadKey: string | null = null,
) {
  const tree = workerTree(threads);
  const counted = countedChildren(tree, nowMs);
  const groups = new Map<
    EnvironmentThreadShell,
    {
      botId: string;
      updatedAt: string;
      members: Map<string, EnvironmentThreadShell>;
      active: EnvironmentThreadShell[];
      issue: WorkerIssue | null;
      open: boolean;
    }
  >();
  for (const t of threads) {
    const node = tree.get(threadKey(t));
    if (!node) continue;
    const { root } = node;
    if (!root.botId || !botIds.has(root.botId) || isRemoved(root) || isRemoved(t)) continue;
    const open = scopedThreadKey(scopeThreadRef(t.environmentId, t.id)) === openThreadKey;
    const status = t.settledOverride === "settled" ? null : workerStatus(t);
    if (status === null && !open) continue;
    const superseded = status !== "working" && t !== root && supersededFailure(node, nowMs);
    if (superseded && !t.runningSubagentCount && !open) continue;
    const group = groups.get(root) ?? {
      botId: root.botId,
      updatedAt: root.updatedAt,
      members: new Map<string, EnvironmentThreadShell>(),
      active: new Array<EnvironmentThreadShell>(),
      issue: null,
      open: false,
    };
    if (open) group.open = true;
    groups.set(root, group);
    if (status === null) continue;
    group.members.set(threadKey(t), t);
    if (status === "working") {
      if (!waitsOnlyForAgents(t)) group.active.push(t);
    } else if (!superseded) {
      const next = {
        kind: status,
        thread: t,
        resetAt: status === "limited" ? workerResetAt(t, nowMs) : null,
      };
      if (preferIssue(next, group.issue, root)) group.issue = next;
    }
    if (t.updatedAt > group.updatedAt) group.updatedAt = t.updatedAt;
  }
  return [...groups]
    .sort(
      (a, b) =>
        b[1].updatedAt.localeCompare(a[1].updatedAt) ||
        threadKey(a[0]).localeCompare(threadKey(b[0])),
    )
    .map(([thread, { members, active, issue, botId, updatedAt, open }]) => {
      const activeChildTitles = active.filter((t) => t !== thread).map((t) => t.title);
      let activeChildCount = activeChildTitles.length;
      for (const parent of members.values()) {
        if (!parent.runningSubagentCount) continue;
        let represented = 0;
        for (const id of counted.get(parent) ?? []) {
          if (members.has(id)) represented++;
        }
        // A workflow's agents have their own shells, so only the workflow itself can be missing one.
        const agents = parent.source.distinctRunningSubagentCount ?? parent.runningSubagentCount;
        activeChildCount += Math.max(0, agents - represented);
      }
      return {
        thread,
        issue,
        botId,
        updatedAt,
        activeChildTitles,
        activeChildCount,
        working: active.length > 0 || activeChildCount > 0,
        open,
      };
    })
    .filter((row) => row.working || row.issue !== null || row.open)
    .map(({ open: _open, ...row }) => row);
}
