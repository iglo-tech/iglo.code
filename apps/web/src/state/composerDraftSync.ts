import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  parseScopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  type ComposerDraftContent,
  createComposerDraftAtoms,
  startComposerDraftSync,
} from "@t3tools/client-runtime/state/composer-draft-sync";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { ComposerNewChat } from "@t3tools/contracts/composerDraft";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { DEFAULT_PROVIDER_INTERACTION_MODE } from "@t3tools/contracts/providerPolicy";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  readDraftSelection,
  saveDraftSelection,
} from "@t3tools/client-runtime/composer-editor/selection";
import * as Atom from "effect/reactivity/Atom";

import {
  type ComposerThreadDraftState,
  composerTargetKey,
  DraftId,
  type DraftSessionState,
  flushComposerDrafts,
  useComposerDraftStore,
} from "../composerDraftStore";
import { browserLocalStorage } from "../browserStorage";
import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { getClientSettings } from "../hooks/useSettings";
import { forgetAttachmentUpload } from "../lib/attachmentUploadQueue";
import { draftItems, draftWithItems } from "../lib/composerDraftItems";
import { trackPendingWorkspaceDefault } from "../lib/draftWorkspaceDefaults";
import { moveDraftToProject } from "../lib/moveDraftToProject";
import { retargetDraftWorkspace } from "../lib/retargetDraftWorkspace";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { hasActiveVoiceInput } from "../speech/voiceInputSession";
import { readProject } from "./entities";
import { readEnvironment } from "./environments";

const STORAGE_KEY = "t3code:composer-draft-sync:v1";

const NO_CONTENT: ComposerDraftContent = { text: "", items: [] };

interface ReadContent {
  readonly draft: ComposerThreadDraftState;
  readonly environmentId: EnvironmentId;
  readonly content: ComposerDraftContent;
}
let lastRead = new Map<string, ReadContent>();

const sameItemSources = (one: ComposerThreadDraftState, other: ComposerThreadDraftState) =>
  one.images === other.images &&
  one.files === other.files &&
  one.terminalContexts === other.terminalContexts &&
  one.reviewComments === other.reviewComments &&
  one.previewAnnotations === other.previewAnnotations &&
  one.threadContexts === other.threadContexts &&
  one.environmentContexts === other.environmentContexts &&
  one.replyTo === other.replyTo &&
  one.awaitedItems === other.awaitedItems;

/** Runs on every typed character, so it encodes a draft's items again only when they change. */
function readContent(
  key: string,
  draft: ComposerThreadDraftState,
  environmentId: EnvironmentId,
): ReadContent {
  const last = lastRead.get(key);
  if (last?.draft === draft && last.environmentId === environmentId) return last;
  const items =
    last?.environmentId === environmentId && sameItemSources(last.draft, draft)
      ? last.content.items
      : draftItems(draft, environmentId);
  return { draft, environmentId, content: { text: draft.prompt, items } };
}

function newChatOf(
  session: DraftSessionState,
  draft: ComposerThreadDraftState | undefined,
): ComposerNewChat {
  const modelSelection = draft?.activeProvider
    ? draft.modelSelectionByProvider[draft.activeProvider]
    : undefined;
  const interactionMode = draft?.interactionMode ?? session.interactionMode;
  return {
    projectId: session.projectId,
    ...(modelSelection ? { modelSelection } : {}),
    runtimeMode: draft?.runtimeMode ?? session.runtimeMode,
    ...(interactionMode === DEFAULT_PROVIDER_INTERACTION_MODE ? {} : { interactionMode }),
    ...(session.workspaceExplicit
      ? {
          workspace: {
            mode: session.envMode,
            // A local chat follows the checkout, so its branch is not a choice.
            baseBranch: session.envMode === "worktree" ? session.branch : null,
            startFromOrigin: session.startFromOrigin,
            ...(session.worktreeRepositories ? { repositories: session.worktreeRepositories } : {}),
          },
        }
      : {}),
    ...(session.group ? { group: session.group } : {}),
    ...(session.captain ? { captain: true } : {}),
  };
}

export const readDrafts = () => {
  const { draftsByThreadKey, draftThreadsByThreadKey } = useComposerDraftStore.getState();
  const contents: Record<string, ComposerDraftContent | null> = {};
  const nextRead = new Map<string, ReadContent>();
  const contentOf = (draftKey: string, environmentId: EnvironmentId) => {
    const draft = draftsByThreadKey[draftKey];
    if (!draft) return NO_CONTENT;
    const read = readContent(draftKey, draft, environmentId);
    nextRead.set(draftKey, read);
    return read.content;
  };
  const newChats: Record<string, ComposerNewChat> = {};
  for (const [draftId, session] of Object.entries(draftThreadsByThreadKey)) {
    const key = scopedThreadKey(scopeThreadRef(session.environmentId, session.threadId));
    const draft = draftsByThreadKey[draftId];
    if (session.promotedTo) {
      // Its thread is still being created. Once the message was handed over, other devices drop it
      // now: this page can close before the thread appears.
      const content = contentOf(draftId, session.environmentId);
      contents[key] = content.text === "" && content.items.length === 0 ? content : null;
    } else if (session.worktreePath !== null || session.checkoutPullRequest) {
      // A chat on a worktree or pull request already checked out here stays here.
      contents[key] = null;
    } else {
      contents[key] = contentOf(draftId, session.environmentId);
      newChats[key] = newChatOf(session, draft);
    }
  }
  for (const key of Object.keys(draftsByThreadKey)) {
    const thread = parseScopedThreadKey(key);
    if (thread !== null) contents[key] = contentOf(key, thread.environmentId);
  }
  lastRead = nextRead;
  return { contents, newChats };
};

/** Lists a chat started on another device, with its settings, among the unsent drafts. */
function addNewChat({ environmentId, threadId }: ScopedThreadRef, newChat: ComposerNewChat) {
  const projectRef = scopeProjectRef(environmentId, newChat.projectId);
  const project = readProject(projectRef);
  const settings = readEnvironment(environmentId)?.serverConfig?.settings;
  // The same id in every tab, so two tabs adding this chat add it once.
  const draftId = DraftId.make(threadId);
  const { workspace } = newChat;
  const session: DraftSessionState = {
    threadId,
    environmentId,
    projectId: newChat.projectId,
    logicalProjectKey: project
      ? deriveLogicalProjectKeyFromSettings(
          project,
          selectProjectGroupingSettings(getClientSettings()),
        )
      : scopedProjectKey(projectRef),
    environmentSelection: "manual",
    createdAt: new Date().toISOString(),
    // Before the project's default is known, ask rather than grant more than it allows.
    runtimeMode:
      newChat.runtimeMode ??
      (settings
        ? resolveProjectSettings(settings, newChat.projectId, project).settings.defaultRuntimeMode
        : "approval-required"),
    interactionMode: newChat.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: workspace?.baseBranch ?? null,
    worktreePath: null,
    envMode: workspace?.mode ?? "local",
    startFromOrigin: workspace?.startFromOrigin ?? false,
    ...(workspace ? { workspaceExplicit: true as const } : {}),
    ...(workspace?.repositories ? { worktreeRepositories: workspace.repositories } : {}),
    ...(newChat.group ? { group: newChat.group } : {}),
    ...(newChat.captain ? { captain: true as const } : {}),
  };
  useComposerDraftStore.setState((state) => ({
    draftThreadsByThreadKey: { ...state.draftThreadsByThreadKey, [draftId]: session },
  }));
  if (newChat.modelSelection) {
    useComposerDraftStore
      .getState()
      .setModelSelection(draftId, newChat.modelSelection, { explicit: true, replaceOptions: true });
  }
  if (!workspace) {
    const current = { envMode: session.envMode, startFromOrigin: session.startFromOrigin };
    trackPendingWorkspaceDefault(
      draftId,
      projectRef,
      current,
      retargetDraftWorkspace(session, projectRef, AbortSignal.timeout(5_000)).then((resolved) => ({
        ...current,
        ...resolved,
      })),
    );
  }
}

/** Where a caret in `previous` belongs in `next`, so it stays by the same words. */
export function moveCaretWithText(previous: string, next: string, caret: number): number {
  const shift = next.length - previous.length;
  if (next.endsWith(previous) && !next.startsWith(previous)) return caret + shift;
  const limit = Math.min(previous.length, next.length);
  let prefix = 0;
  while (prefix < limit && previous[prefix] === next[prefix]) prefix++;
  if (caret <= prefix) return caret;
  let suffix = 0;
  while (suffix < limit - prefix && previous.at(-1 - suffix) === next.at(-1 - suffix)) suffix++;
  return caret >= previous.length - suffix ? caret + shift : next.length - suffix;
}

function keepCaret(draftKey: string, previous: string, next: string) {
  const selection = previous === "" ? null : readDraftSelection(draftKey, previous);
  if (selection === null) return;
  saveDraftSelection(draftKey, next, {
    start: moveCaretWithText(previous, next, selection.start),
    end: moveCaretWithText(previous, next, selection.end),
  });
}

export function applySyncedDraft(
  thread: ScopedThreadRef,
  { text, items }: ComposerDraftContent,
  newChat?: ComposerNewChat,
) {
  const store = useComposerDraftStore.getState();
  const draftId = store.getDraftIdByRef(thread);
  if (newChat && draftId === null) addNewChat(thread, newChat);
  keepCaret(
    composerTargetKey(draftId ?? thread),
    store.getComposerDraft(thread)?.prompt ?? "",
    text,
  );
  const before = store.getComposerDraft(thread);
  store.updateContent(thread, (draft) => ({
    ...draftWithItems(draft, items, thread.environmentId, thread.threadId),
    prompt: text,
  }));
  const after = useComposerDraftStore.getState().getComposerDraft(thread);
  const uploads = new Map(
    [...(after?.images ?? []), ...(after?.files ?? [])].map((held) => [
      held.id,
      held.uploadedAttachmentId,
    ]),
  );
  for (const attachment of [...(before?.images ?? []), ...(before?.files ?? [])]) {
    if (
      !uploads.has(attachment.id) ||
      uploads.get(attachment.id) !== attachment.uploadedAttachmentId
    ) {
      forgetAttachmentUpload(attachment);
    }
  }
  if (!newChat || draftId === null) return;
  if (store.getDraftSession(draftId)?.projectId === newChat.projectId) return;
  const projectRef = scopeProjectRef(thread.environmentId, newChat.projectId);
  const project = readProject(projectRef);
  // Drafts can arrive before the projects do.
  if (!project || !moveDraftToProject(draftId, project)) {
    store.setDraftThreadContext(draftId, { projectRef });
  }
}

/** The field an input method is composing in. Android keeps one open for the word at the caret. */
let composingIn: EventTarget | null = null;
const isComposing = () =>
  composingIn !== null && composingIn instanceof Node && composingIn.isConnected;

export function isBusy(thread: ScopedThreadRef): boolean {
  const store = useComposerDraftStore.getState();
  const draftId = store.getDraftIdByRef(thread);
  // Anything put in a chat that is being sent would be neither sent nor synced.
  if (draftId !== null && store.getDraftSession(draftId)?.promotedTo) return true;
  return isComposing() || hasActiveVoiceInput(composerTargetKey(draftId ?? thread));
}

/** Keeps unsent messages in step with the user's other devices; see `startComposerDraftSync`. */
export function startWebComposerDraftSync(): void {
  const initial = readDrafts();
  const draftsAtom = Atom.make(initial.contents).pipe(Atom.keepAlive);
  const newChatsAtom = Atom.make(initial.newChats).pipe(Atom.keepAlive);
  useComposerDraftStore.subscribe((state, previous) => {
    if (
      state.draftsByThreadKey === previous.draftsByThreadKey &&
      state.draftThreadsByThreadKey === previous.draftThreadsByThreadKey
    ) {
      return;
    }
    const { contents, newChats } = readDrafts();
    appAtomRegistry.set(draftsAtom, contents);
    appAtomRegistry.set(newChatsAtom, newChats);
  });
  const sync = startComposerDraftSync({
    registry: appAtomRegistry,
    atoms: createComposerDraftAtoms(connectionAtomRuntime),
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    draftsAtom,
    newChatsAtom,
    apply: applySyncedDraft,
    busy: isBusy,
    load: async () => {
      try {
        return browserLocalStorage().getItem(STORAGE_KEY);
      } catch {
        return null;
      }
    },
    save: (saved) => {
      try {
        if (flushComposerDrafts()) browserLocalStorage().setItem(STORAGE_KEY, saved);
      } catch {
        // Without it, a restart treats this device's drafts as never synced.
      }
    },
  });
  window.addEventListener("compositionstart", ({ target }) => (composingIn = target), true);
  window.addEventListener("compositionend", () => (composingIn = null), true);
  window.addEventListener("pagehide", sync.flush);
  // A phone that puts the browser in the background can end the page without `pagehide`.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") sync.flush();
  });
}
