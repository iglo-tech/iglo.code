import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import { hasPendingKeys } from "../components/chat/pendingKeys";
import { countPreparingComposerImages } from "../components/chat/preparingComposerImages";
import { carryFanoutSelections } from "../components/chat/useDraftEnvironmentRouting";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  type DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { getClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProjects } from "../state/entities";
import { environmentSummaries } from "../state/presentation";
import { resolveProjectDefaultEnvironmentRef } from "./projectDefaultEnvironment";
import { hasActiveVoiceInput } from "../speech/voiceInputSession";
import { trackPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { retargetDraftWorkspace } from "./retargetDraftWorkspace";
import { seedDraftModelSelection } from "./seedDraftModelSelection";

/** Whether a draft holds content, preparing images, pending keys or active dictation. */
export function draftHasUnsentWork(draftId: DraftId): boolean {
  const key = composerTargetKey(draftId);
  return (
    composerDraftHasUserContent(useComposerDraftStore.getState().getComposerDraft(draftId)) ||
    countPreparingComposerImages(key) > 0 ||
    hasPendingKeys(key) ||
    hasActiveVoiceInput(key)
  );
}

/**
 * Moves an unsent draft with content, preparing images, pending keys or active dictation to
 * `project`. For an empty draft with none of these, the caller should open the project's own
 * draft to avoid replacing it and stranding browser tabs on it. With `followDefaultMachine`,
 * a project picked without naming a machine lands on its default machine, like a new thread does.
 */
export function moveDraftToProject(
  draftId: DraftId,
  requestedProject: EnvironmentProject,
  options?: { readonly followDefaultMachine?: boolean },
): boolean {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  const draft = store.getComposerDraft(draftId);
  if (session === null || session.promotedTo != null || !draftHasUnsentWork(draftId)) {
    return false;
  }
  const clientSettings = getClientSettings();
  const groupingSettings = selectProjectGroupingSettings(clientSettings);
  const projects = readProjects();
  const defaultRef = options?.followDefaultMachine
    ? resolveProjectDefaultEnvironmentRef({
        projectRef: scopeProjectRef(requestedProject.environmentId, requestedProject.id),
        projects,
        groupingSettings,
        defaultEnvironments: clientSettings.projectDefaultEnvironments,
        connectedEnvironmentIds: appAtomRegistry.get(
          environmentSummaries.connectedEnvironmentIdsAtom,
        ),
      })
    : null;
  const project =
    (defaultRef &&
      projects.find(
        (candidate) =>
          candidate.environmentId === defaultRef.environmentId &&
          candidate.id === defaultRef.projectId,
      )) ||
    requestedProject;
  // Secured key files live on the draft's machine and cannot follow it to another.
  if (
    session.environmentId !== project.environmentId &&
    pastedSecretReferenceFiles(draft?.prompt ?? "").length > 0
  ) {
    return false;
  }
  const projectRef = scopeProjectRef(project.environmentId, project.id);
  carryFanoutSelections(session, project.environmentId);
  store.setLogicalProjectDraftThreadId(
    deriveLogicalProjectKeyFromSettings(project, groupingSettings),
    projectRef,
    draftId,
    // Load balancing must not move the draft off the project's default machine.
    defaultRef ? { environmentSelection: "manual", loadBalancedEnvironmentId: null } : undefined,
  );
  if (session.environmentId !== project.environmentId || session.projectId !== project.id) {
    const current = { envMode: session.envMode, startFromOrigin: session.startFromOrigin };
    // A send waits on this; a read stuck on a reconnecting machine falls back to no project file.
    trackPendingWorkspaceDefault(
      draftId,
      projectRef,
      current,
      retargetDraftWorkspace(session, projectRef, AbortSignal.timeout(5_000)).then((workspace) => ({
        ...current,
        ...workspace,
      })),
    );
  }
  seedDraftModelSelection(draftId, projectRef);
  return true;
}
