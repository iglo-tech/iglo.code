import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { threadLimitNoticeResetAt } from "@t3tools/client-runtime/state/thread-execution";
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

export function hideBotWorkerThreads<T extends WorkerLink>(threads: readonly T[]): T[] {
  const tree = workerTree(threads);
  return threads.filter((t) => !tree.has(threadKey(t)));
}

export type WorkerIssue = {
  kind: "limited" | "failed";
  thread: EnvironmentThreadShell;
  resetAt: string | null;
};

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

// v1.6.8 dropped the remote target but kept the allocator's paired task and turn-item IDs.
// Only account for a whole set of linked delegates. An anonymous native slot or an owed
// delivery mixed into the pending list cannot tell us which child the count includes.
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
      !thread.delegatedFrom ||
      parent.thread.source.runningSubagentChildren ||
      isRemoved(thread) ||
      thread.settledOverride === "settled" ||
      !(isThreadWorking(thread) || hasQuotaHold(thread, nowMs))
    )
      continue;
    const children = linked.get(parent.thread) ?? [];
    children.push(id);
    linked.set(parent.thread, children);
  }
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
  root: EnvironmentThreadShell,
  child: EnvironmentThreadShell,
  live: boolean,
) {
  const agents = root.pendingBackgroundTasks.filter((task) => task.kind === "subagent");
  if (agents.length) {
    if (hasPendingChild(root, child)) return true;
    if (!live || !agents.some((task) => pendingChildKey(root, task) === null)) return false;
  }
  if (child.delegatedFrom) {
    return (
      (child.delegatedFrom.environmentId ?? child.environmentId) === root.environmentId &&
      child.delegatedFrom.threadId === root.id
    );
  }
  return child.environmentId === root.environmentId && child.lineage?.parentThreadId === root.id;
}

// An idle delegate may owe only a finished delivery, or wait on another inactive delegate.
function activeWorkers(
  workers: readonly EnvironmentThreadShell[],
  inactive: Set<string>,
  counted: ReadonlyMap<EnvironmentThreadShell, Set<string>>,
) {
  const waiting = workers.filter(
    (t) =>
      t.runtime?.status === "idle" &&
      t.pendingBackgroundTasks.some((task) => task.kind === "subagent") &&
      !backgroundWorkHoldsCompletion(
        t.pendingBackgroundTasks.filter((task) => task.kind !== "subagent"),
      ),
  );
  let changed = true;
  while (changed) {
    changed = false;
    for (const t of waiting) {
      if (inactive.has(threadKey(t))) continue;
      const known = counted.get(t);
      const agents = known
        ? [...known]
        : t.pendingBackgroundTasks
            .filter((task) => task.kind === "subagent")
            .map((task) => pendingChildKey(t, task));
      if (
        t.runningSubagentCount === 0 ||
        (agents.length > 0 &&
          agents.length >= (t.runningSubagentCount ?? 0) &&
          agents.every((id) => id !== null && inactive.has(id)))
      ) {
        inactive.add(threadKey(t));
        changed = true;
      }
    }
  }
  return workers.filter((t) => !inactive.has(threadKey(t)));
}

export function selectWorkingBotThreads(
  threads: readonly EnvironmentThreadShell[],
  botIds: ReadonlySet<string>,
  nowMs = Date.now(),
) {
  const tree = workerTree(threads);
  const counted = countedChildren(tree, nowMs);
  const groups = new Map<
    EnvironmentThreadShell,
    {
      botId: string;
      updatedAt: string;
      workers: EnvironmentThreadShell[];
      inactive: Set<string>;
      issue: WorkerIssue | null;
      direct: number;
    }
  >();
  for (const t of threads) {
    const node = tree.get(threadKey(t));
    if (!node) continue;
    const { root } = node;
    if (
      !root.botId ||
      !botIds.has(root.botId) ||
      isRemoved(root) ||
      isRemoved(t) ||
      t.settledOverride === "settled"
    )
      continue;
    const issue = isThreadWorking(t) ? null : resolveThreadListStatus(t);
    if (issue !== null && issue !== "limited" && issue !== "failed") continue;
    if (issue && t !== root && supersededFailure(node, nowMs)) continue;
    const group = groups.get(root) ?? {
      botId: root.botId,
      updatedAt: root.updatedAt,
      workers: new Array<EnvironmentThreadShell>(),
      inactive: new Set<string>(),
      issue: null,
      direct: 0,
    };
    if (issue === null) {
      group.workers.push(t);
    } else {
      group.inactive.add(threadKey(t));
      const next = {
        kind: issue,
        thread: t,
        resetAt: issue === "limited" ? workerResetAt(t, nowMs) : null,
      };
      if (preferIssue(next, group.issue, root)) group.issue = next;
    }
    const held = issue === "limited" && hasQuotaHold(t, nowMs);
    // A finished delivery can still be pending, even for a snoozed child.
    if (
      t !== root &&
      (counted.get(root)?.has(threadKey(t)) ??
        ((issue === null || held) && legacyDirectChild(root, t, issue === null)))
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
    .map(([thread, { direct, workers, inactive, issue, botId, updatedAt }]) => {
      const active = activeWorkers(workers, inactive, counted);
      const activeChildTitles = active.filter((t) => t !== thread).map((t) => t.title);
      const activeChildCount =
        activeChildTitles.length + Math.max(0, (thread.runningSubagentCount ?? 0) - direct);
      return {
        thread,
        issue,
        botId,
        updatedAt,
        activeChildTitles,
        activeChildCount,
        working: active.length > 0 || activeChildCount > 0,
      };
    })
    .filter((row) => row.working || row.issue !== null);
}
