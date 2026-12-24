import {
  resolveProjectDisplayTitle,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { scratchProjectDefaultLabel } from "@t3tools/client-runtime/state/scratch-project-title";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowRun } from "@t3tools/contracts/workflow";
import { useMessages } from "gt-react";

import { useClientSettings } from "../../hooks/useSettings";
import { useProjects, useQuietThreadShellsSelector } from "../../state/entities";
import { useProjectIconFallbacks } from "../../state/projects";
import { useEnvironmentMachine } from "../../state/environments";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ProjectFavicon } from "../ProjectFavicon";
import { workflowRunProjectKeys } from "../sidebar/sidebarWorkflows";
import { workflowRunKey, type WorkflowServer } from "./workflowInbox.logic";

export interface WorkflowRunProject {
  readonly project: EnvironmentProject;
  /** As a thread of the project names it. */
  readonly name: string;
}

/** The project each run is for, by `workflowRunKey`; a run of no known project is left out. */
export function useWorkflowRunProjects(
  runs: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly run: WorkflowRun }>,
): ReadonlyMap<string, WorkflowRunProject> {
  const m = useMessages();
  const projects = useProjects();
  const settings = useClientSettings(selectProjectGroupingSettings);
  const byKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project]),
  );
  // As text, so threads changing without moving a run to another project render nothing.
  const projectKeys = JSON.parse(
    useQuietThreadShellsSelector((threads) =>
      JSON.stringify(workflowRunProjectKeys(runs, threads, byKey)),
    ),
  ) as ReadonlyArray<string | null>;
  const named = new Map<string, WorkflowRunProject>();
  for (const key of new Set(projectKeys)) {
    const project = key === null ? undefined : byKey.get(key);
    if (key === null || project === undefined) continue;
    named.set(key, {
      project,
      name:
        scratchProjectDefaultLabel(project, m) ??
        resolveProjectDisplayTitle(project, projects, settings),
    });
  }
  return new Map(
    runs.flatMap(({ environmentId, run }, index) => {
      const project = named.get(projectKeys[index] ?? "");
      return project === undefined
        ? []
        : [[workflowRunKey({ environmentId, runId: run.runId }), project] as const];
    }),
  );
}

/** The projects of every run read from `servers`, and of `unlisted`, one read on its own. */
export function useWorkflowFleetProjects(
  servers: ReadonlyArray<WorkflowServer>,
  unlistedOn: EnvironmentId | null,
  unlisted: WorkflowRun | null,
) {
  return useWorkflowRunProjects([
    ...servers.flatMap(({ environmentId, snapshot }) =>
      (snapshot?.runs ?? []).map((run) => ({ environmentId, run })),
    ),
    ...(unlistedOn === null || unlisted === null
      ? []
      : [{ environmentId: unlistedOn, run: unlisted }]),
  ]);
}

/** The project a run is for, as thread rows name theirs. */
export function WorkflowRunProjectName({ project }: { readonly project: WorkflowRunProject }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <WorkflowRunProjectIcon project={project.project} className="size-3 shrink-0" />
      <span dir="auto" className="truncate">
        {project.name}
      </span>
    </span>
  );
}

/** The server a run is on, said quietly, as thread rows say it. */
export function WorkflowRunServer({
  server,
}: {
  readonly server: { readonly environmentId: EnvironmentId; readonly label: string };
}) {
  const machine = useEnvironmentMachine(server.environmentId);
  return (
    <span className="flex min-w-0 items-center gap-1 text-muted-foreground">
      <EnvironmentMachineIcon aria-hidden kind={machine} className="size-3 shrink-0" />
      <span dir="auto" className="truncate">
        {server.label}
      </span>
    </span>
  );
}

export function WorkflowRunProjectIcon({
  project,
  className,
}: {
  readonly project: EnvironmentProject;
  readonly className: string;
}) {
  const settings = useClientSettings(selectProjectGroupingSettings);
  const fallbackProjects = useProjectIconFallbacks(project, settings);
  return (
    <ProjectFavicon project={project} fallbackProjects={fallbackProjects} className={className} />
  );
}
