import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

import { getClientSettings, saveSharedPreference, useClientSettings } from "./hooks/useSettings";

interface ProjectRef {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
}

const projectKey = (project: ProjectRef) => `${project.environmentId}\u0000${project.id}`;

/** The project's last choice, which a new draft starts from; undefined before the first one. */
export function useRememberedWorktreeRepositories(
  project: ProjectRef | null,
): ReadonlyArray<string> | undefined {
  return useClientSettings((settings) =>
    project === null ? undefined : settings.worktreeRepositoriesByProject[projectKey(project)],
  );
}

/** Empty until the user names one: each repository then starts from its own default branch. */
export function useWorktreeBaseBranch(project: ProjectRef | null): string {
  return useClientSettings((settings) =>
    project === null ? "" : (settings.worktreeBaseBranchByProject[projectKey(project)] ?? ""),
  );
}

export function readWorktreeBaseBranch(project: ProjectRef): string {
  return getClientSettings().worktreeBaseBranchByProject[projectKey(project)] ?? "";
}

export function setWorktreeBaseBranch(project: ProjectRef, baseBranch: string): void {
  void saveSharedPreference("worktreeBaseBranchByProject", (current) => ({
    ...current,
    [projectKey(project)]: baseBranch,
  }));
}

export function rememberWorktreeRepositories(
  project: ProjectRef,
  repositoryPaths: ReadonlyArray<string>,
): void {
  void saveSharedPreference("worktreeRepositoriesByProject", (current) => ({
    ...current,
    [projectKey(project)]: repositoryPaths,
  }));
}
