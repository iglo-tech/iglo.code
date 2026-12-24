import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { deriveLogicalProjectKeyFromSettings } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveProjectDefaultEnvironmentRef,
  withProjectDefaultEnvironment,
} from "./projectDefaultEnvironment";

const macMini = EnvironmentId.make("mac-mini");
const workhorse = EnvironmentId.make("workhorse");
const groupingSettings = {
  sidebarProjectGroupingMode: "repository" as const,
  sidebarProjectGroupingOverrides: {},
};

function makeProject(
  environmentId: EnvironmentId,
  name: string,
  workspaceRoot: string,
  overrides: Partial<EnvironmentProject> = {},
): EnvironmentProject {
  return {
    id: ProjectId.make(name),
    environmentId,
    title: name,
    workspaceRoot,
    repositoryIdentity: {
      canonicalKey: "github.com/igloczek/iglo-email",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/igloczek/iglo-email.git",
      },
      provider: SourceControlProviderKind.make("github"),
      owner: "igloczek",
      name: "iglo-email",
      rootPath: workspaceRoot,
    },
    defaultModelSelection: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    scripts: [],
    ...overrides,
  };
}

const onMacMini = makeProject(macMini, "mac-mini-checkout", "/Users/me/iglo-email");
const onWorkhorse = makeProject(workhorse, "workhorse-checkout", "/home/me/iglo-email");
const projectKey = deriveLogicalProjectKeyFromSettings(onMacMini, groupingSettings);

function resolve(
  overrides: Partial<Parameters<typeof resolveProjectDefaultEnvironmentRef>[0]> = {},
) {
  return resolveProjectDefaultEnvironmentRef({
    projectRef: scopeProjectRef(macMini, onMacMini.id),
    projects: [onMacMini, onWorkhorse],
    groupingSettings,
    defaultEnvironments: { [projectKey]: workhorse },
    connectedEnvironmentIds: [macMini, workhorse],
    ...overrides,
  });
}

describe("resolveProjectDefaultEnvironmentRef", () => {
  it("starts the project's new threads on its default machine", () => {
    expect(resolve()).toEqual(scopeProjectRef(workhorse, onWorkhorse.id));
  });

  it("keeps the requested checkout when it is already on the default machine", () => {
    const projectRef = scopeProjectRef(workhorse, onWorkhorse.id);
    expect(resolve({ projectRef })).toEqual(projectRef);
  });

  it("does nothing for a project without a default machine", () => {
    expect(resolve({ defaultEnvironments: {} })).toBeNull();
  });

  it("falls back to the requested machine while the default one is offline", () => {
    expect(resolve({ connectedEnvironmentIds: [macMini] })).toBeNull();
  });

  it("falls back when the default machine has no live checkout of the project", () => {
    expect(resolve({ projects: [onMacMini] })).toBeNull();
    expect(
      resolve({
        projects: [onMacMini, { ...onWorkhorse, archivedAt: "2026-11-02T00:00:00.000Z" }],
      }),
    ).toBeNull();
  });

  it("starts on the repository root, not a subfolder checkout", () => {
    const subfolder = makeProject(workhorse, "workhorse-subfolder", "/home/me/iglo-email/web", {
      repositoryIdentity: { ...onWorkhorse.repositoryIdentity!, rootPath: "/home/me/iglo-email" },
    });
    expect(resolve({ projects: [onMacMini, subfolder, onWorkhorse] })).toEqual(
      scopeProjectRef(workhorse, onWorkhorse.id),
    );
  });
});

describe("withProjectDefaultEnvironment", () => {
  it("sets and clears one project's default machine", () => {
    const set = withProjectDefaultEnvironment({ other: macMini }, projectKey, workhorse);
    expect(set).toEqual({ other: macMini, [projectKey]: workhorse });
    expect(withProjectDefaultEnvironment(set, projectKey, null)).toEqual({ other: macMini });
  });
});
