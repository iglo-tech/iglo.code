import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

export interface BotThreadRow {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectId: ProjectId | null;
  readonly status: string | null;
}

/**
 * iglo.code fork: the threads a bot started, newest first. A launch is recorded on the launched
 * thread (here or, delegated from here, in a linked environment); a delegated task in the bot's
 * own projection, since idle children are left out of the shells.
 */
export function selectBotThreadRows(input: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  /** A delegated task runs in the bot's project. */
  readonly botProjectId: ProjectId | null;
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
}): ReadonlyArray<BotThreadRow> {
  const shellByKey = new Map(
    input.shells.map((shell) => [`${shell.environmentId}:${shell.id}`, shell]),
  );
  const rows = new Map<string, BotThreadRow & { readonly startedAt: number }>();
  const add = (row: BotThreadRow, startedAt: number) => {
    const key = `${row.environmentId}:${row.threadId}`;
    if (!rows.has(key)) rows.set(key, { ...row, startedAt });
  };
  const shellRow = (shell: EnvironmentThreadShell): BotThreadRow => ({
    environmentId: shell.environmentId,
    threadId: shell.id,
    title: shell.title,
    projectId: shell.projectId,
    // A live run first, else how the last one ended.
    status:
      shell.runtime && shell.runtime.status !== "idle"
        ? shell.runtime.status
        : (shell.latestRun?.status ?? null),
  });
  for (const shell of input.shells) {
    const launchedHere =
      shell.environmentId === input.environmentId && shell.launchedByThreadId === input.botThreadId;
    const launchedThere =
      shell.delegatedFrom?.environmentId === input.environmentId &&
      shell.delegatedFrom.threadId === input.botThreadId;
    if (launchedHere || launchedThere) add(shellRow(shell), Date.parse(shell.createdAt));
  }
  for (const agent of input.subagents) {
    if (agent.origin !== "app_owned") continue;
    const target =
      agent.remoteChild !== undefined
        ? { environmentId: agent.remoteChild.environmentId, threadId: agent.remoteChild.threadId }
        : agent.childThreadId === null
          ? null
          : { environmentId: input.environmentId, threadId: agent.childThreadId };
    if (target === null) continue;
    const shell = shellByKey.get(`${target.environmentId}:${target.threadId}`);
    add(
      {
        ...target,
        title: shell?.title ?? agent.title ?? agent.prompt.split("\n", 1)[0] ?? "",
        projectId:
          shell?.projectId ??
          (target.environmentId === input.environmentId ? input.botProjectId : null),
        status: agent.status,
      },
      DateTime.toEpochMillis(agent.startedAt ?? agent.updatedAt),
    );
  }
  return [...rows.values()]
    .toSorted((left, right) => right.startedAt - left.startedAt)
    .map(({ startedAt: _startedAt, ...row }) => row);
}
