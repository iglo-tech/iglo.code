import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/**
 * iglo.code fork: the global input router. Preview, send and move are guarded mutations (they run
 * the text generation model or send as the user); reads list moves and the router's stats.
 */
export function createForkRouterEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    preview: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:fork-router:preview",
      tag: WS_METHODS.forkRouterPreview,
    }),
    send: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:fork-router:send",
      tag: WS_METHODS.forkRouterSend,
    }),
    move: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:fork-router:move",
      tag: WS_METHODS.forkRouterMove,
    }),
    read: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:fork-router:read",
      tag: WS_METHODS.forkRouterRead,
      staleTimeMs: 30_000,
      idleTtlMs: 5 * 60_000,
    }),
  };
}

export interface RoleTopic<Id extends string = string> {
  readonly threadId: Id;
  readonly title: string;
  readonly updatedAt: string;
}

/** Open topics grouped under their role, newest first; threads without a role are left out. */
export function groupTopicsByRole<
  T extends {
    readonly id: string;
    readonly title: string;
    readonly agentRole?: string | null;
    readonly updatedAt: string;
    readonly archivedAt: string | null;
  },
>(
  threads: ReadonlyArray<T>,
): ReadonlyArray<{ readonly role: string; readonly topics: ReadonlyArray<RoleTopic<T["id"]>> }> {
  const byRole = new Map<string, Array<RoleTopic<T["id"]>>>();
  for (const thread of threads) {
    if (thread.agentRole == null || thread.archivedAt !== null) continue;
    const topics = byRole.get(thread.agentRole) ?? [];
    topics.push({ threadId: thread.id, title: thread.title, updatedAt: thread.updatedAt });
    byRole.set(thread.agentRole, topics);
  }
  return [...byRole]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([role, topics]) => ({
      role,
      topics: topics.toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
    }));
}
