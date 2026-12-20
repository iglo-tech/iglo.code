import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  workflowReferenceIssue,
  workflowReferencePullRequest,
  workflowReferenceThreadId,
} from "@t3tools/client-runtime/workflows";
import type { EnvironmentId, WorkflowRun } from "@t3tools/contracts";

type AgentThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "projectId" | "workflowRun" | "snoozedUntil" | "archivedAt"
>;

export function sidebarWorkflowEntries(
  sources: readonly { environmentId: EnvironmentId; runs: readonly WorkflowRun[] }[],
  threads: readonly AgentThread[],
  scope: ReadonlySet<string> | null,
  now: string,
) {
  if (!sources.some((source) => source.runs.length)) return [];
  const projects = new Map<string, string>();
  const agents = new Map<string, AgentThread[]>();
  for (const thread of threads) {
    projects.set(
      `${thread.environmentId}:${thread.id}`,
      `${thread.environmentId}:${thread.projectId}`,
    );
    const origin = thread.workflowRun;
    if (!origin) continue;
    const key = JSON.stringify([origin.environmentId, origin.runId]);
    const attempts = agents.get(key) ?? [];
    attempts.push(thread);
    agents.set(key, attempts);
  }
  return sources
    .flatMap(({ environmentId, runs }) =>
      runs.flatMap((run) => {
        // Older servers ignore the sidebar option and send the regular history window.
        if (run.status === "completed" || run.status === "skipped" || run.status === "cancelled")
          return [];
        const key = JSON.stringify([environmentId, run.runId]);
        const attempts = agents.get(key) ?? [];
        const subject = run.subject;
        const ref =
          subject && (workflowReferenceIssue(subject) ?? workflowReferencePullRequest(subject));
        const threadId = subject && workflowReferenceThreadId(subject);
        const project = ref
          ? `${environmentId}:${ref.projectId}`
          : threadId
            ? projects.get(`${environmentId}:${threadId}`)
            : undefined;
        if (
          scope &&
          (project
            ? !scope.has(project)
            : !attempts.some((t) => scope.has(`${t.environmentId}:${t.projectId}`)))
        )
          return [];
        const agent = attempts.find(
          (t) => !scope || scope.has(`${t.environmentId}:${t.projectId}`),
        );
        const projectKey = project ?? (agent && `${agent.environmentId}:${agent.projectId}`);
        const agentWakes = [
          ...new Set(
            attempts.flatMap((t) =>
              t.archivedAt === null && t.snoozedUntil && t.snoozedUntil > now
                ? [t.snoozedUntil]
                : [],
            ),
          ),
        ].sort();
        return [{ key, environmentId, run, agentWakes, projectKey }];
      }),
    )
    .sort((a, b) => b.run.updatedAt.localeCompare(a.run.updatedAt));
}
