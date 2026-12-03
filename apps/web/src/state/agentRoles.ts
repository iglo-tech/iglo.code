import { WS_METHODS, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "./server";

/** iglo.code fork: the environment's role files, re-read whenever its settings change. */
const agentRolesList = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:fork:agent-roles",
  tag: WS_METHODS.forkRolesList,
  staleTimeMs: 30_000,
  idleTtlMs: 5 * 60_000,
  refreshTrigger: ({ environmentId }) => serverEnvironment.settingsValueAtom(environmentId),
});

export const agentRolesListAtom = (environmentId: EnvironmentId) =>
  agentRolesList({ environmentId, input: {} });

/** A draft thread's role, applied when its first message creates the thread. */
export const draftAgentRoleAtom = Atom.family((_key: string) =>
  Atom.make<string | null>(null).pipe(Atom.keepAlive),
);

export const draftAgentRoleKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
  `${environmentId}:${threadId}`;

/** The draft's role as a bootstrap field for the command that creates the thread. */
export function draftAgentRoleField(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): { readonly agentRole?: string } {
  const role = appAtomRegistry.get(draftAgentRoleAtom(draftAgentRoleKey(environmentId, threadId)));
  return role === null ? {} : { agentRole: role };
}
