import {
  type AgentRoleName,
  idleCompactionOf,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type ProjectId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as AgentRoles from "../agentRoles/AgentRoles.ts";

/**
 * iglo.code fork: the refusal for a role binding that cannot load or whose scope excludes the
 * project. The orchestrator calls this for every way in (web, MCP, scheduled work); a server built
 * without the roles service, such as a narrow test harness, binds without checking.
 */
export const checkAgentRoleBinding = (
  roles: Option.Option<AgentRoles.AgentRolesShape>,
  input: { readonly roleName: AgentRoleName; readonly projectId: ProjectId },
): Effect.Effect<string | undefined> =>
  Option.match(roles, {
    onNone: () => Effect.undefined,
    onSome: (service) =>
      service.checkBinding(input).pipe(
        Effect.as(undefined),
        Effect.catch((error) => Effect.succeed(error.message)),
      ),
  });

/** Changing a thread's role on a thread with history marks it so its next run starts fresh. */
export function agentRoleBindingUpdate(
  thread: Pick<OrchestrationV2AppThread, "agentRole">,
  next: AgentRoleName | null,
  hasHistory: boolean,
  now: DateTime.Utc,
): Pick<OrchestrationV2AppThread, "agentRole" | "agentRoleChangedAt"> | undefined {
  if ((thread.agentRole ?? null) === next) return undefined;
  return { agentRole: next, ...(hasHistory ? { agentRoleChangedAt: now } : {}) };
}

/**
 * A session only ever carries its own role, but prompt-delivered providers keep an earlier role's
 * text in their history. So the first run after a role change starts with a fresh context. An idle
 * compaction is not that run: it would summarize the old role's session into the new one.
 */
export function agentRoleChangeNeedsFreshContext(projection: {
  readonly thread: Pick<OrchestrationV2AppThread, "agentRoleChangedAt">;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "requestedAt" | "userMessageId">>;
  readonly messages: ReadonlyArray<
    Parameters<typeof idleCompactionOf>[0] & { readonly id: OrchestrationV2Run["userMessageId"] }
  >;
}): boolean {
  const changedAt = projection.thread.agentRoleChangedAt;
  if (changedAt == null) return false;
  const changedMs = DateTime.toEpochMillis(changedAt);
  return !projection.runs.some((run) => {
    if (DateTime.toEpochMillis(run.requestedAt) < changedMs) return false;
    const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
    return message === undefined || idleCompactionOf(message) === undefined;
  });
}
