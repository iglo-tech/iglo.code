import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  workflowReferenceIssue,
  workflowReferencePullRequest,
  workflowReferenceThreadId,
} from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowRun } from "@t3tools/contracts/workflow";

type AgentThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "projectId" | "workflowRun" | "snoozedUntil" | "archivedAt"
>;

function indexAgentThreads(threads: readonly AgentThread[]) {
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
  return { projects, agents };
}

/** The projects a run belongs to: its subject's, else its agents', else where it was started. */
function runProjectKeys(
  environmentId: EnvironmentId,
  run: WorkflowRun,
  { projects, agents }: ReturnType<typeof indexAgentThreads>,
  knownProjects: { has(key: string): boolean },
): readonly string[] {
  const attempts = agents.get(JSON.stringify([environmentId, run.runId])) ?? [];
  const subject = run.subject;
  const ref = subject && (workflowReferenceIssue(subject) ?? workflowReferencePullRequest(subject));
  const threadId = subject && workflowReferenceThreadId(subject);
  const subjectProject = ref
    ? `${environmentId}:${ref.projectId}`
    : threadId
      ? projects.get(`${environmentId}:${threadId}`)
      : undefined;
  const originProject = run.originProjectId && `${environmentId}:${run.originProjectId}`;
  return (
    [
      subjectProject ? [subjectProject] : [],
      attempts.map((t) => `${t.environmentId}:${t.projectId}`),
      originProject ? [originProject] : [],
    ].find((keys) => keys.some((key) => knownProjects.has(key))) ?? []
  );
}

/** The project each run is shown with outside the sidebar, the same one its row there wears. */
export function workflowRunProjectKeys(
  runs: readonly { environmentId: EnvironmentId; run: WorkflowRun }[],
  threads: readonly AgentThread[],
  knownProjects: { has(key: string): boolean },
): readonly (string | null)[] {
  const index = indexAgentThreads(threads);
  return runs.map(
    ({ environmentId, run }) => runProjectKeys(environmentId, run, index, knownProjects)[0] ?? null,
  );
}

/** The project of each run with a question open, which the project rail counts like a thread's. */
export function sidebarWorkflowAskProjectKeys(
  sources: readonly { environmentId: EnvironmentId; runs: readonly WorkflowRun[] }[],
  threads: readonly AgentThread[],
  knownProjects: { has(key: string): boolean },
): readonly (string | null)[] {
  const asking = sources.flatMap(({ environmentId, runs }) =>
    runs.flatMap((run) => (run.asks === true ? [{ environmentId, run }] : [])),
  );
  return asking.length === 0 ? [] : workflowRunProjectKeys(asking, threads, knownProjects);
}

export function sidebarWorkflowEntries(
  sources: readonly { environmentId: EnvironmentId; runs: readonly WorkflowRun[] }[],
  threads: readonly AgentThread[],
  knownProjects: { has(key: string): boolean },
  scope: ReadonlySet<string> | null,
  now: string,
) {
  if (!sources.some((source) => source.runs.length)) return [];
  const index = indexAgentThreads(threads);
  return sources
    .flatMap(({ environmentId, runs }) =>
      allWorkflowRunNodes(groupWorkflowRuns([], runs, [])).flatMap((node) => {
        const { run } = node;
        // Older servers ignore the sidebar option and send the regular history window.
        if (run.status === "completed" || run.status === "skipped" || run.status === "cancelled")
          return [];
        const key = JSON.stringify([environmentId, run.runId]);
        const attempts = index.agents.get(key) ?? [];
        const runProjects = runProjectKeys(environmentId, run, index, knownProjects);
        const projectKey = scope ? runProjects.find((key) => scope.has(key)) : runProjects[0];
        // A run with no known project is listed in every scope: hiding it would lose it.
        if (scope && runProjects.length > 0 && !projectKey) return [];
        const agentWakes = [
          ...new Set(
            attempts.flatMap((t) =>
              t.archivedAt === null && t.snoozedUntil && t.snoozedUntil > now
                ? [t.snoozedUntil]
                : [],
            ),
          ),
        ].sort();
        return [{ key, environmentId, node, run, agentWakes, projectKey }];
      }),
    )
    .sort((a, b) => b.run.updatedAt.localeCompare(a.run.updatedAt));
}
