import { type BrowserStorage } from "~/browserStorage";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import * as Schema from "effect/Schema";

export const UNDATED_PULL_REQUEST_UPDATED_AT = "1970-01-01T00:00:00.000Z";

export type PullRequestSnapshotStorage = Pick<BrowserStorage, "getItem" | "setItem" | "removeItem">;

export interface PullRequestDetailSnapshotRef {
  readonly host?: string | undefined;
  readonly projectId: string;
  readonly repository: string;
  readonly number: number;
}

const pullRequestDetailSnapshotKey = (
  environmentId: string,
  reference: PullRequestDetailSnapshotRef,
) =>
  reference.host
    ? (`t3.pullRequests.detail:${JSON.stringify([environmentId, reference.projectId, reference.host.toLowerCase(), reference.repository.toLowerCase(), reference.number])}` as const)
    : (`t3.pullRequests.detail:${environmentId}:${reference.projectId}:${reference.repository}#${reference.number}` as const);

const decodeDetailSnapshot = Schema.decodeUnknownOption(PullRequestDetail);

export function resolveDisplayedPullRequestDetail(input: {
  readonly live: PullRequestDetail | null;
  readonly cached: PullRequestDetail | null;
  readonly reference: PullRequestDetailSnapshotRef;
}): PullRequestDetail | null {
  if (input.live !== null) return input.live;
  if (
    input.cached === null ||
    input.cached.projectId !== input.reference.projectId ||
    input.cached.repository.toLowerCase() !== input.reference.repository.toLowerCase() ||
    input.cached.number !== input.reference.number
  ) {
    return null;
  }
  if (input.reference.host === undefined) return input.cached;
  const link = sourceControlClients.parseChangeRequestUrl(input.cached.url)?.link;
  return link !== undefined && (link.authority ?? link.host) === input.reference.host.toLowerCase()
    ? input.cached
    : null;
}

export function readPullRequestDetailSnapshot(
  storage: PullRequestSnapshotStorage | undefined,
  environmentId: string,
  reference: PullRequestDetailSnapshotRef,
): PullRequestDetail | null {
  try {
    const raw =
      storage?.getItem(pullRequestDetailSnapshotKey(environmentId, reference)) ??
      (reference.host === undefined
        ? null
        : storage?.getItem(
            pullRequestDetailSnapshotKey(environmentId, { ...reference, host: undefined }),
          ));
    if (!raw) return null;
    const decoded = decodeDetailSnapshot(JSON.parse(raw));
    return decoded._tag === "Some"
      ? resolveDisplayedPullRequestDetail({ live: null, cached: decoded.value, reference })
      : null;
  } catch {
    return null;
  }
}

const PULL_REQUEST_DETAIL_SNAPSHOT_INDEX_KEY = "t3.pullRequests.recentDetails";
const PULL_REQUEST_DETAIL_SNAPSHOT_LIMIT = 20;

type SnapshotKey = ReturnType<typeof pullRequestDetailSnapshotKey>;
const isSnapshotKey = (key: unknown): key is SnapshotKey =>
  typeof key === "string" && key.startsWith("t3.pullRequests.detail:");

function readPullRequestDetailSnapshotIndex(storage: PullRequestSnapshotStorage): SnapshotKey[] {
  try {
    const keys: unknown = JSON.parse(
      storage.getItem(PULL_REQUEST_DETAIL_SNAPSHOT_INDEX_KEY) ?? "[]",
    );
    return Array.isArray(keys) ? keys.filter(isSnapshotKey) : [];
  } catch {
    return [];
  }
}

export function writePullRequestDetailSnapshot(
  storage: PullRequestSnapshotStorage | undefined,
  environmentId: string,
  reference: PullRequestDetailSnapshotRef,
  detail: PullRequestDetail,
): void {
  if (!storage) return;
  try {
    const key = pullRequestDetailSnapshotKey(environmentId, reference);
    const recent = readPullRequestDetailSnapshotIndex(storage).filter((entry) => entry !== key);
    recent.push(key);
    for (const evicted of recent.splice(0, recent.length - PULL_REQUEST_DETAIL_SNAPSHOT_LIMIT)) {
      storage.removeItem(evicted);
    }
    storage.setItem(PULL_REQUEST_DETAIL_SNAPSHOT_INDEX_KEY, JSON.stringify(recent));
    storage.setItem(key, JSON.stringify(detail));
  } catch {}
}
