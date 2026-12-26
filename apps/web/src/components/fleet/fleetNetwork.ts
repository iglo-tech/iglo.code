import { peerLinkHealth, type PeerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type * as DateTime from "effect/DateTime";

import type { FleetHost } from "./fleetHosts";

/** What the client knows of the links one machine holds to others. */
export type FleetLinkList =
  | { readonly state: "loaded"; readonly links: ReadonlyArray<PeerLinkSummary> }
  | { readonly state: "loading" }
  | { readonly state: "error" };

export type FleetNetworkTone = "ok" | "warning" | "critical";

export interface FleetLinkProblem {
  readonly fromId: EnvironmentId;
  readonly fromLabel: string;
  readonly toId: EnvironmentId;
  readonly toLabel: string;
  readonly health: PeerLinkHealth;
  readonly tone: Exclude<FleetNetworkTone, "ok">;
}

export interface FleetHostNetwork {
  /** Machines it links to or is linked from, as far as the loaded lists tell. */
  readonly peers: number;
  /** Its own list was read, or another read list names it: `peers` is not a guess. */
  readonly known: boolean;
  /** Links from or to it that need attention, worst first. */
  readonly problems: ReadonlyArray<FleetLinkProblem>;
  readonly tone: FleetNetworkTone;
}

export interface FleetNetwork {
  readonly links: number;
  readonly problems: ReadonlyArray<FleetLinkProblem>;
  /** Every machine's links were read and each links to every other one. */
  readonly fullyLinked: boolean;
  readonly checking: boolean;
  /** Machines whose links could not be read: their trouble would not show. */
  readonly unreadable: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly byHost: ReadonlyMap<EnvironmentId, FleetHostNetwork>;
}

const NO_NETWORK: FleetHostNetwork = { peers: 0, known: false, problems: [], tone: "ok" };

/**
 * Expired and failing links are broken. A link not answering usually means the machine is off,
 * and one about to expire still works, so both only ask for a look.
 */
function problemTone(health: PeerLinkHealth): FleetLinkProblem["tone"] | null {
  if (health.kind === "expired" || health.kind === "failing") return "critical";
  if (health.kind === "unreachable" || health.expiresInDays !== null) return "warning";
  return null;
}

const worse = (left: FleetNetworkTone, right: FleetNetworkTone): FleetNetworkTone =>
  left === "critical" || right === "critical"
    ? "critical"
    : left === "warning" || right === "warning"
      ? "warning"
      : "ok";

/**
 * The fleet's links reduced to what needs saying: how many there are, whether everyone reaches
 * everyone, and the ones in trouble. Links that work are counted, never drawn one by one.
 */
export function fleetNetwork(input: {
  readonly hosts: ReadonlyArray<FleetHost>;
  readonly lists: ReadonlyMap<EnvironmentId, FleetLinkList>;
  readonly now: DateTime.Utc;
}): FleetNetwork {
  const labels = new Map(input.hosts.map((host) => [host.environmentId, host.label]));
  const peers = new Map<EnvironmentId, Set<EnvironmentId>>();
  const seen = new Set<string>();
  const problems: FleetLinkProblem[] = [];
  let checking = false;
  const unreadable: Array<{ environmentId: EnvironmentId; label: string }> = [];
  const peer = (from: EnvironmentId, to: EnvironmentId) => {
    const set = peers.get(from);
    if (set === undefined) peers.set(from, new Set([to]));
    else set.add(to);
  };
  for (const [fromId, list] of input.lists) {
    if (list.state === "loading") checking = true;
    if (list.state === "error") {
      unreadable.push({ environmentId: fromId, label: labels.get(fromId) ?? fromId });
    }
    if (list.state !== "loaded") continue;
    for (const link of list.links) {
      const key = `${fromId}>${link.environmentId}`;
      if (link.environmentId === fromId || seen.has(key)) continue;
      seen.add(key);
      peer(fromId, link.environmentId);
      peer(link.environmentId, fromId);
      const health = peerLinkHealth(link, input.now);
      const tone = problemTone(health);
      if (tone === null) continue;
      problems.push({
        fromId,
        fromLabel: labels.get(fromId) ?? fromId,
        toId: link.environmentId,
        toLabel: labels.get(link.environmentId) ?? link.label,
        health,
        tone,
      });
    }
  }
  problems.sort(
    (left, right) =>
      Number(right.tone === "critical") - Number(left.tone === "critical") ||
      left.fromLabel.localeCompare(right.fromLabel) ||
      left.toLabel.localeCompare(right.toLabel),
  );
  const byHost = new Map<EnvironmentId, FleetHostNetwork>();
  for (const host of input.hosts) {
    const own = problems.filter(
      (problem) => problem.fromId === host.environmentId || problem.toId === host.environmentId,
    );
    byHost.set(host.environmentId, {
      peers: peers.get(host.environmentId)?.size ?? 0,
      known:
        input.lists.get(host.environmentId)?.state === "loaded" || peers.has(host.environmentId),
      problems: own,
      tone: own.reduce<FleetNetworkTone>((tone, problem) => worse(tone, problem.tone), "ok"),
    });
  }
  const fullyLinked =
    input.hosts.length > 1 &&
    input.hosts.every((host) => {
      const list = input.lists.get(host.environmentId);
      return (
        list?.state === "loaded" &&
        input.hosts.every(
          (other) =>
            other.environmentId === host.environmentId ||
            seen.has(`${host.environmentId}>${other.environmentId}`),
        )
      );
    });
  return { links: seen.size, problems, fullyLinked, checking, unreadable, byHost };
}

export const fleetHostNetwork = (network: FleetNetwork, environmentId: EnvironmentId) =>
  network.byHost.get(environmentId) ?? NO_NETWORK;

/** How many columns of cards fit, so each row of the map can draw its own branch. */
export function fleetMapColumns(width: number, minCard: number, gap: number, max = 4): number {
  return Math.max(1, Math.min(max, Math.floor((width + gap) / (minCard + gap))));
}

export function fleetMapRows<T>(items: ReadonlyArray<T>, columns: number): T[][] {
  const rows: T[][] = [];
  for (let start = 0; start < items.length; start += columns) {
    rows.push(items.slice(start, start + columns));
  }
  return rows;
}
