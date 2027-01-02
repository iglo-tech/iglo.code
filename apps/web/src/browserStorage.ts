import type { ClientSettings } from "@t3tools/contracts/settings";

/**
 * Everything the web client keeps in the browser. A preference, a folded section or a dismissed
 * notice belongs in `ClientSettingsSchema`, where it follows the user to every device.
 * There is no kind for a preference here, and none may be added.
 */
type BrowserStorageUse =
  /** An older browser copy, imported once by `legacyBrowserPreferences.ts` and then removed. */
  | { readonly movedTo: keyof ClientSettings | ReadonlyArray<keyof ClientSettings> }
  /** The same, for the entry `as` of a shared record. */
  | { readonly movedTo: "expandedSections" | "dismissedNotices"; readonly as: string }
  /** A copy of something a server holds, kept to start sooner or while offline. */
  | { readonly cacheOf: string }
  /** Work that is not finished or sent yet. */
  | { readonly draft: string }
  /** Connections, reloads, migrations and other state the user never sets. */
  | { readonly technical: string }
  /** What is open in this window, and how large. */
  | { readonly window: string };

const DRAFT = { draft: "Not sent yet." };
const COMPOSER_DRAFT = {
  draft: "Unsent work. Draft sync brings it to other devices through its own server storage.",
};
const RELOAD = { technical: "Carries one action across a reload." };
const SIZE = { window: "A size in pixels that fits this screen." };
const OPEN_VIEWS = { window: "Which panels and tabs this window shows for a thread." };
const SAME_BROWSER = { technical: "Identifies this browser." };
const CONNECT = { technical: "State of T3 Connect, which is off in this fork." };
const section = <const Id extends string>(as: Id) => ({ movedTo: "expandedSections", as }) as const;
const notice = <const Id extends string>(as: Id) => ({ movedTo: "dismissedNotices", as }) as const;

/** Session storage and IndexedDB names included. A trailing `*` stands for an id. */
export const BROWSER_STORAGE = {
  "t3code:client-settings:v1": {
    cacheOf: "`clientPreferences`, used only while no server can hold them.",
  },
  "iglo-code:shared-preferences:v1": {
    cacheOf: "`clientPreferences` as last seen, so a page opens the way the user left it.",
  },
  "iglo-code:fork-client-defaults-version": { technical: "A migration marker of the key above." },
  "iglo-code:replaced-preferences:v1": {
    technical:
      "Marks older choices of this browser as imported, and keeps those a shared one replaced.",
  },

  // Index.html reads these before any server answers.
  "t3code:theme": { cacheOf: "`themePreference`" },
  "t3code:theme-follow-system": { cacheOf: "`themePreference`" },
  "t3code:theme-appearance-mode": { cacheOf: "`themePreference`" },
  "t3code:theme-halves:v1": { cacheOf: "`themePreference`" },
  "t3code:themes:v1": { cacheOf: "`customThemes`" },
  "t3code:environment-themes:v1": { cacheOf: "Themes published by a server." },
  "t3code:default-theme-applied:v2:*": { technical: "Which default theme this browser applied." },
  "t3code:default-appearance-applied:v1:*": {
    technical: "Which default appearance this browser applied.",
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
    cacheOf: "Read markers, and the preferences that sharedPreferenceStores.ts shares.",
  },
  "t3code:renderer-state:*": { cacheOf: "Older names of `t3code:ui-state:v1`." },
  "codething:renderer-state:*": { cacheOf: "Older names of `t3code:ui-state:v1`." },
  "t3code:diff-panel-state:v1": OPEN_VIEWS,
  "t3code:right-panel-state:v2": OPEN_VIEWS,
  "t3code:terminal-state:v1": OPEN_VIEWS,
  "t3code:closed-views:v2": { window: "Closed views this window can reopen." },

  "t3code:composer-drafts:v1": COMPOSER_DRAFT,
  "t3code:composer-draft-image:v1:*": COMPOSER_DRAFT,
  "t3code:composer-draft-sync:v1": {
    technical: "What each synced draft last looked like on the server, so a sent draft stays gone.",
  },
  "t3code:prompt-stash:v1": DRAFT,
  "t3code:prompt-stash:v2": DRAFT,
  "t3code:voice-recordings": DRAFT,
  "t3code:pull-request-review-drafts:v1": DRAFT,
  "iglo:bot-draft:v1:*": DRAFT,
  "t3code:welcome-import-selection:*": DRAFT,
  "t3code:thread-triage-outbox": DRAFT,
  "t3code.side-chat-unconfirmed-fork.*": DRAFT,
  "t3:guest-awaiting-rows": RELOAD,

  "t3code:browser-history:v1": {
    technical: "Addresses the preview visited, recorded on every page load. Nobody sets them.",
  },
  "t3code:thread-search-history:v1": { movedTo: "threadSearchHistory" },
  "t3code:last-used-project:v1": {
    technical: "Where this browser was last, recorded on every change of thread.",
  },
  "t3code:last-invoked-script-by-project": { movedTo: "lastInvokedScriptByProject" },
  "t3code:update-everything-result:v1": RELOAD,
  "t3code:chunk-load-reloaded": RELOAD,
  "t3code:boot-failed-at": RELOAD,
  "t3code:snap-shot-setup-resume:v1": RELOAD,
  "t3code:prompt-link-launched:*": RELOAD,
  "t3code:prompt-link-opener": {
    technical: "Read only by the hosted app, which is off in this fork.",
  },

  "t3code:remote-open-hint-seen": notice("remote-open"),
  "t3code:version-mismatch-dismissals:v1": notice("version-mismatch"),
  "t3code:connect-onboarding-opt-out:v1": CONNECT,
  "t3code:connect-devices-seen-through": CONNECT,
  "iglo-code:install-prompt-answered": {
    technical: "That the install popup was answered here. Every device installs its own copy.",
  },
  "t3code:codex-cli-notice-dismissals": notice("codex-cli"),
  "t3code:desktop-welcome-sign-in-skipped:v1": CONNECT,
  "t3:chatgpt-sharing-welcome:v1": notice("chatgpt-sharing"),
  "t3code:dismissed-app-modal-entries": { technical: "Entries of this tab's own history." },
  "t3code:dismissed-manual-update": notice("manual-update"),
  "t3code:voice-raw-audio-hint:v1": notice("voice-raw-audio"),
  "t3code:resume-compaction-dismissed:*": notice("resume-compaction:*"),
  "t3code:fallback-notice-dismissed:*": notice("fallback:*"),
  "t3code:permission-update:v1:*": {
    technical: "That this browser's own pairing was reported as outdated.",
  },
  "t3code:host-request-mute-until:*": CONNECT,

  chat_thread_sidebar_width: SIZE,
  chat_thread_sidebar_open: { cacheOf: "`expandedSections`, for the first paint" },
  "t3code:preview-panel-width": SIZE,
  "t3code:preview-panel-width:*": SIZE,
  "t3code:issue-panel-width": SIZE,
  "t3code:pull-request-panel-width": SIZE,
  "t3code:diff-file-tree-width": SIZE,
  "t3code.fileExplorerWidth": SIZE,

  "t3code:sidebar:settled-expanded": section("settled"),
  "t3code:sidebar:snoozed-expanded": section("snoozed"),
  "t3code:sidebar:working-expanded": section("working"),
  "t3code:sidebar:scheduled-expanded": section("scheduled"),
  "iglo-code:sidebar:workflows-expanded": section("workflows"),
  "t3code:sidebar:collapsed-groups": section("group"),
  "iglo-code:sidebar:bot-expanded:*": section("bot:*"),
  "t3code:thread-details-expanded:v1:*": section("thread:*"),
  "t3code:thread-details:collapsed-limits:*": section("limits:*"),
  "t3code.fileTreeExpandedDirectories": {
    window: "Open folders of a worktree's file tree, up to 2,000 paths.",
  },

  "t3code:connection-runtime": {
    technical: "Servers this browser is paired with, their credentials and cached threads.",
  },
  "iglo-code:primary-environment:v1": {
    cacheOf: "Which server this origin reached last, so a page opens on its saved threads.",
  },
  "iglo-code:last-view:v1": {
    cacheOf: "The open chat as last drawn, for index.html to show while the app loads.",
  },
  "iglo.code:linked-machines:v1": { cacheOf: "Machines the server is linked to." },
  "t3code:github-routing:*": {
    technical: "Trust in a paired server, bound to this browser's own connection to it.",
  },
  "t3code:cloud-auth": CONNECT,
  "t3code:analytics-device-id": SAME_BROWSER,
  "t3.backgroundActivity.clientId": SAME_BROWSER,
  "t3code:telemetry-primary-lock": { cacheOf: "The telemetry lock of the primary server." },
  "t3code:browser-traces:unsent": { technical: "Traces waiting to be sent." },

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
  hasLocalStorage() ? localStorage : window.localStorage;
export const hasLocalStorage = () => typeof localStorage !== "undefined";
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
