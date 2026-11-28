import type { SidebarProjectSettlement } from "@t3tools/contracts/settings";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ProjectSettlingThread {
  readonly environmentId: string;
  readonly projectId: string;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly latestUserMessageAt?: string | null;
  readonly latestUserAuthoredMessageAt?: string | null;
  readonly latestRun: {
    readonly requestedAt: string | null;
    readonly startedAt: string | null;
    readonly completedAt: string | null;
  } | null;
}

export interface ProjectSettlingGroup {
  readonly projectKey: string;
  readonly createdAt: string;
  readonly pinned: boolean;
  readonly memberProjects: ReadonlyArray<{ readonly environmentId: string; readonly id: string }>;
}

function timestampMs(value: string | null | undefined): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

/**
 * When someone last worked in the thread: the user wrote, or a run was asked for, started or
 * ended. Not `updatedAt`, which settling, snoozing and renaming also move.
 */
function threadActivityMs(thread: ProjectSettlingThread): number {
  return Math.max(
    timestampMs(thread.createdAt),
    timestampMs(thread.latestUserAuthoredMessageAt ?? thread.latestUserMessageAt),
    timestampMs(thread.latestRun?.requestedAt),
    timestampMs(thread.latestRun?.startedAt),
    timestampMs(thread.latestRun?.completedAt),
  );
}

/**
 * Each project's latest activity across its threads in every environment, falling back to when
 * the project was added.
 */
export function resolveProjectLastActivity(
  groups: ReadonlyArray<ProjectSettlingGroup>,
  threads: ReadonlyArray<ProjectSettlingThread>,
): Map<string, number> {
  const groupKeyByProjectRef = new Map<string, string>();
  const activityByProjectKey = new Map<string, number>();
  for (const group of groups) {
    activityByProjectKey.set(group.projectKey, timestampMs(group.createdAt));
    for (const member of group.memberProjects) {
      groupKeyByProjectRef.set(`${member.environmentId}\0${member.id}`, group.projectKey);
    }
  }
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    const key = groupKeyByProjectRef.get(`${thread.environmentId}\0${thread.projectId}`);
    if (key === undefined) continue;
    const activity = threadActivityMs(thread);
    if (activity > (activityByProjectKey.get(key) ?? Number.NEGATIVE_INFINITY)) {
      activityByProjectKey.set(key, activity);
    }
  }
  return activityByProjectKey;
}

/** Pinned projects first, then each part by latest activity; ties keep their given order. */
export function sortProjectsByLastActivity<G extends ProjectSettlingGroup>(
  groups: ReadonlyArray<G>,
  activityByProjectKey: ReadonlyMap<string, number>,
): G[] {
  const activityOf = (group: G) =>
    activityByProjectKey.get(group.projectKey) ?? Number.NEGATIVE_INFINITY;
  return groups
    .map((group, index) => ({ group, index, activity: activityOf(group) }))
    .toSorted(
      (left, right) =>
        Number(right.group.pinned) - Number(left.group.pinned) ||
        (right.activity === left.activity ? 0 : right.activity > left.activity ? 1 : -1) ||
        left.index - right.index,
    )
    .map(({ group }) => group);
}

/**
 * The rail projects that settled: nothing happened in them for `autoSettleAfterDays`, or they
 * were settled by hand and nothing happened since. Unsettling by hand counts as activity.
 * Pinned projects never settle.
 */
export function resolveSettledProjectKeys(input: {
  readonly groups: ReadonlyArray<ProjectSettlingGroup>;
  readonly activityByProjectKey: ReadonlyMap<string, number>;
  readonly settlements: Readonly<Record<string, SidebarProjectSettlement>>;
  readonly autoSettleAfterDays: number | null;
  readonly now: number;
}): Set<string> {
  const autoSettleBefore =
    input.autoSettleAfterDays === null
      ? Number.NEGATIVE_INFINITY
      : input.now - input.autoSettleAfterDays * DAY_MS;
  const settled = new Set<string>();
  for (const group of input.groups) {
    if (group.pinned) continue;
    const settlement = input.settlements[group.projectKey];
    const settlementAt = timestampMs(settlement?.at);
    const lastActivity = Math.max(
      input.activityByProjectKey.get(group.projectKey) ?? Number.NEGATIVE_INFINITY,
      settlement?.settled === false ? settlementAt : Number.NEGATIVE_INFINITY,
    );
    if (
      (settlement?.settled === true && settlementAt >= lastActivity) ||
      lastActivity < autoSettleBefore
    ) {
      settled.add(group.projectKey);
    }
  }
  return settled;
}
