import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  type ProjectGroupingSettings,
  resolveGroupDefaultProject,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";

/**
 * The checkout a new thread in `projectRef`'s project starts in when the user picked a default
 * machine for that project. Null when no default applies: none is set, the project has no
 * checkout there, or that machine is not connected.
 */
export function resolveProjectDefaultEnvironmentRef(input: {
  readonly projectRef: ScopedProjectRef;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly groupingSettings: ProjectGroupingSettings;
  readonly defaultEnvironments: Readonly<Record<string, EnvironmentId>>;
  readonly connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
}): ScopedProjectRef | null {
  const project = input.projects.find(
    (candidate) =>
      candidate.environmentId === input.projectRef.environmentId &&
      candidate.id === input.projectRef.projectId,
  );
  if (!project || project.isScratch) return null;
  const key = deriveLogicalProjectKeyFromSettings(project, input.groupingSettings);
  const environmentId = input.defaultEnvironments[key];
  if (!environmentId || !input.connectedEnvironmentIds.includes(environmentId)) return null;
  if (environmentId === project.environmentId) return input.projectRef;
  const liveProjects = input.projects.filter((candidate) => candidate.archivedAt == null);
  const member = liveProjects.find(
    (candidate) =>
      candidate.environmentId === environmentId &&
      deriveLogicalProjectKeyFromSettings(candidate, input.groupingSettings) === key,
  );
  if (!member) return null;
  const target = resolveGroupDefaultProject(member, liveProjects, input.groupingSettings);
  return scopeProjectRef(target.environmentId, target.id);
}

export function withProjectDefaultEnvironment(
  current: Readonly<Record<string, EnvironmentId>>,
  projectKey: string,
  environmentId: EnvironmentId | null,
): Record<string, EnvironmentId> {
  const { [projectKey]: _previous, ...rest } = current;
  return environmentId === null ? rest : { ...rest, [projectKey]: environmentId };
}
