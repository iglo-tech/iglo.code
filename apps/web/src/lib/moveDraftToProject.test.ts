import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { composerTargetKey, DraftId, useComposerDraftStore } from "../composerDraftStore";
import { readPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { moveDraftToProject } from "./moveDraftToProject";

const destinationWorkspace = vi.hoisted(() => ({
  read: null as Promise<{ envMode?: "local" | "worktree" }> | null,
}));
const defaultMachine = vi.hoisted(() => ({
  ref: null as { environmentId: string; projectId: string } | null,
  projects: [] as unknown[],
}));
vi.mock("./projectDefaultEnvironment", () => ({
  resolveProjectDefaultEnvironmentRef: () => defaultMachine.ref,
}));
vi.mock("../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/entities")>()),
  readProjects: () => defaultMachine.projects,
}));
const voiceInput = vi.hoisted(() => ({ ownerKey: null as string | null }));
vi.mock("../speech/voiceInputSession", () => ({
  hasActiveVoiceInput: (ownerKey: string) => voiceInput.ownerKey === ownerKey,
}));
vi.mock("./retargetDraftWorkspace", () => ({
  retargetDraftWorkspace: () => destinationWorkspace.read ?? Promise.resolve({}),
}));

const environmentId = EnvironmentId.make("environment-local");
const draftId = DraftId.make("draft-1");

function makeProject(name: string): EnvironmentProject {
  return {
    id: ProjectId.make(name),
    environmentId,
    title: name,
    workspaceRoot: `/work/${name}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    scripts: [],
  };
}

const current = makeProject("current");
const added = makeProject("added");
const currentRef = scopeProjectRef(environmentId, current.id);
const addedRef = scopeProjectRef(environmentId, added.id);

beforeEach(() => {
  destinationWorkspace.read = null;
  defaultMachine.ref = null;
  defaultMachine.projects = [];
  voiceInput.ownerKey = null;
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  useComposerDraftStore.getState().setProjectDraftThreadId(currentRef, draftId);
});

describe("moveDraftToProject", () => {
  it("moves a draft the user wrote in, leaving no draft behind in its old project", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftId, "Plan the next project");

    expect(moveDraftToProject(draftId, added)).toBe(true);

    expect(store.getDraftSessionByProjectRef(addedRef)?.draftId).toBe(draftId);
    expect(store.getDraftSessionByProjectRef(currentRef)).toBeNull();
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Plan the next project");
  });

  it("moves an empty draft with active voice input", () => {
    voiceInput.ownerKey = composerTargetKey(draftId);

    expect(moveDraftToProject(draftId, added)).toBe(true);
    const store = useComposerDraftStore.getState();
    expect(store.getDraftSessionByProjectRef(addedRef)?.draftId).toBe(draftId);
    expect(store.getDraftSessionByProjectRef(currentRef)).toBeNull();
  });

  it("leaves an empty draft in its project", () => {
    expect(moveDraftToProject(draftId, added)).toBe(false);

    const store = useComposerDraftStore.getState();
    expect(store.getDraftSessionByProjectRef(currentRef)?.draftId).toBe(draftId);
    expect(store.getDraftSessionByProjectRef(addedRef)).toBeNull();
  });

  it("applies the destination's workspace default, which a send waits for", async () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftId, "Plan the next project");
    store.setDraftThreadContext(draftId, { envMode: "local" });
    const read = Promise.withResolvers<{ envMode?: "local" | "worktree" }>();
    destinationWorkspace.read = read.promise;

    moveDraftToProject(draftId, added);
    const sendWaits = readPendingWorkspaceDefault(draftId);
    expect(sendWaits).not.toBeNull();

    read.resolve({ envMode: "worktree" });
    await sendWaits;
    expect(store.getDraftSession(draftId)?.envMode).toBe("worktree");
  });

  describe("for a project picked without naming a machine", () => {
    const remoteEnvironmentId = EnvironmentId.make("environment-remote");
    const onDefault = { ...makeProject("added-remote"), environmentId: remoteEnvironmentId };
    const onDefaultRef = scopeProjectRef(remoteEnvironmentId, onDefault.id);

    beforeEach(() => {
      defaultMachine.ref = onDefaultRef;
      defaultMachine.projects = [added, onDefault];
      useComposerDraftStore.getState().setPrompt(draftId, "Plan the next project");
    });

    it("moves the draft to the project's default machine, kept there over load balancing", () => {
      expect(moveDraftToProject(draftId, added, { followDefaultMachine: true })).toBe(true);

      const session = useComposerDraftStore.getState().getDraftSession(draftId);
      expect(session).toMatchObject({
        environmentId: remoteEnvironmentId,
        projectId: onDefault.id,
        environmentSelection: "manual",
        loadBalancedEnvironmentId: null,
      });
    });

    it("keeps a machine the caller chose", () => {
      moveDraftToProject(draftId, added);

      expect(useComposerDraftStore.getState().getDraftSession(draftId)).toMatchObject({
        environmentId,
        projectId: added.id,
      });
    });
  });
});
