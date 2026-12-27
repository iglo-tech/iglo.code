import type { BotRecord } from "@t3tools/contracts/bots";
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

export function hideBotWorkerThreads<
  T extends {
    environmentId: string;
    id: string;
    botId?: string | undefined;
    launchedByThreadId?: string | undefined;
    lineage?: { parentThreadId: string | null } | null | undefined;
    delegatedFrom?: { environmentId?: string; threadId: string } | null | undefined;
  },
>(threads: readonly T[]): T[] {
  const hidden = new Set<string>();
  const key = (env: string, id: string) => env + "\0" + id;
  for (const t of threads) if (t.botId !== undefined) hidden.add(key(t.environmentId, t.id));
  let changed = hidden.size > 0;
  while (changed) {
    changed = false;
    for (const t of threads) {
      const id = key(t.environmentId, t.id);
      if (hidden.has(id)) continue;
      if (
        (t.launchedByThreadId && hidden.has(key(t.environmentId, t.launchedByThreadId))) ||
        (t.lineage?.parentThreadId && hidden.has(key(t.environmentId, t.lineage.parentThreadId))) ||
        (t.delegatedFrom &&
          hidden.has(
            key(t.delegatedFrom.environmentId ?? t.environmentId, t.delegatedFrom.threadId),
          ))
      ) {
        hidden.add(id);
        changed = true;
      }
    }
  }
  return threads.filter((t) => !hidden.has(key(t.environmentId, t.id)));
}
