import type { ClientSettings } from "@t3tools/contracts/settings";

/**
 * Everything the web client keeps in the browser. A preference belongs in `ClientSettingsSchema`,
 * where it follows the user to every device; only what makes sense in one browser belongs here.
 */
type BrowserStorageUse =
  /** An older browser copy, imported once by `legacyBrowserPreferences.ts` and then removed. */
  | { readonly movedTo: keyof ClientSettings | ReadonlyArray<keyof ClientSettings> }
  /** A copy of something a server holds, kept to start sooner or while offline. */
  | { readonly cacheOf: string }
  /** Why it must not follow the user to another device. */
  | { readonly local: string };

const DRAFT = { local: "Unfinished work." };
const HISTORY = { local: "History of this browser." };
const DISMISSED = { local: "A dismissed notice or hint." };
const SIZE = { local: "A size that fits this screen." };
const FOLDED = { local: "Expanded and collapsed sections differ between a phone and a desktop." };
const OPEN_VIEWS = { local: "What is open in this browser." };
const SAME_BROWSER = { local: "Identifies this browser." };

/** Session storage and IndexedDB names included. A trailing `*` stands for an id. */
export const BROWSER_STORAGE = {
  "t3code:client-settings:v1": {
    cacheOf: "`clientPreferences`, used only while no server can hold them.",
  },
  "iglo-code:fork-client-defaults-version": { local: "A migration marker of the key above." },
  "iglo-code:replaced-preferences:v1": {
    local:
      "Marks older choices of this browser as imported, and keeps those a shared one replaced.",
  },

  // Index.html reads these before any server answers.
  "t3code:theme": { cacheOf: "`themePreference`" },
  "t3code:theme-follow-system": { cacheOf: "`themePreference`" },
  "t3code:theme-appearance-mode": { cacheOf: "`themePreference`" },
  "t3code:theme-halves:v1": { cacheOf: "`themePreference`" },
  "t3code:themes:v1": { cacheOf: "`customThemes`" },
  "t3code:environment-themes:v1": { cacheOf: "Themes published by a server." },
  "t3code:default-theme-applied:v2:*": { local: "Which default theme this browser applied." },
  "t3code:default-appearance-applied:v1:*": {
    local: "Which default appearance this browser applied.",
  },

  "t3code:typography-advanced": { movedTo: "advancedTypography" },
  "t3code.resizeImageAttachments": { movedTo: "resizeImageAttachments" },
  "t3code:voice-audio-grant:v1": { movedTo: "voiceAudioChoice" },
  "t3code:voice-audio-grant:v1:saved:*": { movedTo: "voiceAudioChoice" },
  "t3code:voice-raw-audio:v1": { movedTo: "voiceRawAudio" },
  "t3code:voice-cleanup-grant:v1": { movedTo: "voiceCleanupGrant" },
  "t3code.diffHideTestFiles": { movedTo: "diffHideTestFiles" },
  "t3code.diffFileTreeOpen": { movedTo: "diffFileTreeOpen" },
  "t3code.pullRequestFileTreeOpen": { movedTo: "pullRequestFileTreeOpen" },
  "t3code.fileExplorerOpen": { movedTo: "fileExplorerOpen" },
  "t3code.renderMarkdown": { movedTo: "renderMarkdownFiles" },
  "t3code.renderMarkdownInDialog": { movedTo: "renderMarkdownInDialog" },
  "t3code.renderBrowserFile": { movedTo: "renderBrowserFiles" },
  "t3code.renderTable": { movedTo: "renderTableFiles" },
  "t3code.renderMermaid": { movedTo: "renderMermaidFiles" },
  "t3code:pull-request-comment-filter:v1": { movedTo: "pullRequestCommentFilter" },
  "t3code:pull-request-comment-order:v1": { movedTo: "pullRequestCommentOrder" },
  "t3code.linkedPullRequestsSort": { movedTo: "linkedPullRequestsSort" },
  "t3.pullRequests.preferences": { movedTo: "pullRequestListPreferences" },
  "t3.issues.preferences": { movedTo: "issueListPreferences" },
  "t3.pullRequests.savedViews": { movedTo: "pullRequestSavedViews" },
  "t3.issues.savedViews": { movedTo: "issueSavedViews" },
  "t3code:usage-page-preferences:v1": { movedTo: "usagePage" },
  "t3code:usage-limits:show-other-models": { movedTo: "usageShowOtherModels" },
  "t3code.hiddenNavigationEntries": { movedTo: "hiddenNavigationEntries" },
  "iglo-code:sidebar:attention-scope": { movedTo: "sidebarAttentionScope" },
  "iglo-code:sidebar:bots-scope": { movedTo: "sidebarBotsScope" },
  "t3code:last-enabled-project-grouping-mode": { movedTo: "sidebarLastProjectGrouping" },
  "t3code:last-editor": { movedTo: "preferredEditor" },
  "t3code:worktree-repository-choices:v1": {
    movedTo: ["worktreeRepositoriesByProject", "worktreeBaseBranchByProject"],
  },

  "t3code:ui-state:v1": {
    local: "Read markers and expanded projects. sharedPreferenceStores.ts shares its preferences.",
  },
  "t3code:renderer-state:*": { local: "Older names of `t3code:ui-state:v1`." },
  "codething:renderer-state:*": { local: "Older names of `t3code:ui-state:v1`." },
  "t3code:diff-panel-state:v1": OPEN_VIEWS,
  "t3code:sidebar-project-scope:v1": {
    local: "The project filter of one tab, which starts from `sidebarProjectScopeKeys`.",
  },
  "t3code:right-panel-state:v2": OPEN_VIEWS,
  "t3code:terminal-state:v1": OPEN_VIEWS,
  "t3code:closed-views:v2": HISTORY,

  "t3code:composer-drafts:v1": DRAFT,
  "t3code:composer-draft-image:v1:*": DRAFT,
  "t3code:prompt-stash:v1": DRAFT,
  "t3code:prompt-stash:v2": DRAFT,
  "t3code:voice-recordings": DRAFT,
  "t3code:pull-request-review-drafts:v1": DRAFT,
  "iglo:bot-draft:v1:*": DRAFT,
  "t3code:welcome-import-selection:*": DRAFT,
  "t3code:thread-triage-outbox": DRAFT,
  "t3code.side-chat-unconfirmed-fork.*": DRAFT,
  "t3:guest-awaiting-rows": DRAFT,

  "t3code:browser-history:v1": HISTORY,
  "t3code:thread-search-history:v1": HISTORY,
  "t3code:last-used-project:v1": HISTORY,
  "t3code:last-invoked-script-by-project": HISTORY,
  "t3code:update-everything-result:v1": HISTORY,
  "t3code:chunk-load-reloaded": HISTORY,
  "t3code:boot-failed-at": HISTORY,
  "t3code:snap-shot-setup-resume:v1": HISTORY,
  "t3code:prompt-link-launched:*": HISTORY,
  "t3code:prompt-link-opener": {
    local: "Which app opens links on this device. Only the hosted app, which is off, reads it.",
  },

  "t3code:remote-open-hint-seen": DISMISSED,
  "t3code:version-mismatch-dismissals:v1": DISMISSED,
  "t3code:connect-onboarding-opt-out:v1": DISMISSED,
  "t3code:connect-devices-seen-through": DISMISSED,
  "t3code:codex-cli-notice-dismissals": DISMISSED,
  "t3code:desktop-welcome-sign-in-skipped:v1": DISMISSED,
  "t3:chatgpt-sharing-welcome:v1": DISMISSED,
  "t3code:dismissed-app-modal-entries": DISMISSED,
  "t3code:dismissed-manual-update": DISMISSED,
  "t3code:voice-raw-audio-hint:v1": DISMISSED,
  "t3code:resume-compaction-dismissed:*": DISMISSED,
  "t3code:fallback-notice-dismissed:*": DISMISSED,
  "t3code:permission-update:v1:*": DISMISSED,
  "t3code:host-request-mute-until:*": DISMISSED,

  chat_thread_sidebar_width: SIZE,
  chat_thread_sidebar_open: SIZE,
  "t3code:preview-panel-width": SIZE,
  "t3code:preview-panel-width:*": SIZE,
  "t3code:issue-panel-width": SIZE,
  "t3code:pull-request-panel-width": SIZE,
  "t3code:diff-file-tree-width": SIZE,
  "t3code.fileExplorerWidth": SIZE,

  "t3code:sidebar:settled-expanded": FOLDED,
  "t3code:sidebar:snoozed-expanded": FOLDED,
  "t3code:sidebar:working-expanded": FOLDED,
  "t3code:sidebar:scheduled-expanded": FOLDED,
  "iglo-code:sidebar:workflows-expanded": FOLDED,
  "t3code:sidebar:collapsed-groups": FOLDED,
  "iglo-code:sidebar:bot-expanded:*": FOLDED,
  "t3code:thread-details-expanded:v1:*": FOLDED,
  "t3code:thread-details:collapsed-limits:*": FOLDED,
  "t3code.fileTreeExpandedDirectories": FOLDED,

  "t3code:connection-runtime": {
    local: "Servers this browser is paired with, their credentials and cached threads.",
  },
  "iglo.code:linked-machines:v1": { local: "Machines this browser reached through a server." },
  "t3code:github-routing:*": { local: "Access policy: servers this browser lets act for it." },
  "t3code:cloud-auth": { local: "Holds credentials." },
  "t3code:analytics-device-id": SAME_BROWSER,
  "t3.backgroundActivity.clientId": SAME_BROWSER,
  "t3code:telemetry-primary-lock": { cacheOf: "The telemetry lock of the primary server." },
  "t3code:browser-traces:unsent": { local: "Traces waiting to be sent." },

  "t3code:project-favicons": { cacheOf: "Project icons." },
  "t3code:browser-favicons:v1": { cacheOf: "Site icons." },
  "t3-acp-registry-icons-v1": { cacheOf: "Agent icons." },
  "t3code.messageVideoSizes": { cacheOf: "Measured video sizes." },
  "t3code:html-render-heights:v1": { cacheOf: "Measured heights." },
  "t3.pullRequests.recentDetails": { cacheOf: "Pull requests." },
  "t3.pullRequests.detail:*": { cacheOf: "Pull requests." },
  "t3.pullRequests.listScopes": { cacheOf: "Pull request lists." },
  "t3.pullRequests.listScope:*": { cacheOf: "Pull request lists." },
  "t3.pullRequests.list:*": { cacheOf: "Pull request lists." },
} as const satisfies Record<string, BrowserStorageUse>;

type KeyOf<Name> = Name extends `${infer Prefix}*` ? `${Prefix}${string}` : Name;

/**
 * If the compiler rejects a key: a preference goes to `ClientSettingsSchema` and is read with
 * `useSharedPreference`. Anything else is added to `BROWSER_STORAGE` with a reason.
 */
export type BrowserStorageKey = KeyOf<keyof typeof BROWSER_STORAGE>;

export interface BrowserStorage {
  readonly length: number;
  readonly key: (index: number) => string | null;
  readonly getItem: (key: BrowserStorageKey) => string | null;
  readonly setItem: (key: BrowserStorageKey, value: string) => void;
  readonly removeItem: (key: BrowserStorageKey) => void;
}

/** Throws where the browser blocks storage, like `window.localStorage`. */
export const browserLocalStorage = (): BrowserStorage => window.localStorage;
export const browserSessionStorage = (): BrowserStorage => window.sessionStorage;
/** For libraries that take a whole `Storage`; name the registered key at the call. */
export const wholeLocalStorage = (..._keys: [BrowserStorageKey, ...BrowserStorageKey[]]) =>
  window.localStorage;
export const wholeSessionStorage = (..._keys: [BrowserStorageKey, ...BrowserStorageKey[]]) =>
  window.sessionStorage;
export const hasBrowserDatabases = () => typeof indexedDB !== "undefined";
export const openBrowserDatabase = (name: BrowserStorageKey, version?: number) =>
  indexedDB.open(name, version);
/** Null where the page has no caches, such as over plain HTTP. */
export const openBrowserCache = async (name: BrowserStorageKey) =>
  typeof caches === "undefined" ? null : await caches.open(name);
/** The name of a persisted zustand store. */
export const storageKey = (key: BrowserStorageKey): BrowserStorageKey => key;
