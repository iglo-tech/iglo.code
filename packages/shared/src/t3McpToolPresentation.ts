export type T3McpToolLogo = "iglo-code";

export interface T3McpToolPresentation {
  readonly displayName: string;
  readonly logo: T3McpToolLogo;
}

export type T3McpToolSummaryAction =
  | "capabilities"
  | "delegate"
  | "task-status"
  | "task-cancel"
  | "schedule-run"
  | "schedule-create"
  | "schedule-list"
  | "schedule-update"
  | "schedule-delete"
  | "thread-create"
  | "thread-list"
  | "thread-read"
  | "thread-send"
  | "thread-wait"
  | "thread-interrupt"
  | "workflow-stop"
  | "background-wait"
  | "thread-configuration"
  | "thread-configure"
  | "thread-fork"
  | "thread-merge"
  | "thread-search"
  | "thread-transfers"
  | "thread-organize"
  | "thread-update"
  | "queue-list"
  | "queue-read"
  | "queue-edit"
  | "queue-cancel"
  | "queue-reorder"
  | "queue-steer"
  | "question-list"
  | "question-read"
  | "question-respond"
  | "secret-request"
  | "worktree-handoff"
  | "worktree-list"
  | "worktree-status"
  | "project-list"
  | "project-read"
  | "project-create"
  | "project-update"
  | "project-delete"
  | "project-clone"
  | "environment-read"
  | "environment-links"
  | "environment-link"
  | "environment-unlink"
  | "environment-update"
  | "theme-read"
  | "theme-set"
  | "provider-status"
  | "provider-fleet"
  | "provider-install"
  | "provider-sign-in"
  | "widget-set"
  | "widget-list"
  | "widget-delete"
  | "mcp-server-list"
  | "mcp-server-update"
  | "mcp-server-remove"
  | "attachment-prepare"
  | "attachment-discard"
  | "attachment-send"
  | "link-pr"
  | "unlink-pr"
  | "list-prs"
  | "watch-pr"
  | "unwatch-pr"
  | "write-pr-guides"
  | "read-pr-guide"
  | "list-issues"
  | "read-issue"
  | "create-issue"
  | "comment-issue"
  | "set-issue-state"
  | "link-issue"
  | "unlink-issue"
  | "list-thread-issues"
  | "read-pr"
  | "list-repo-prs"
  | "search-repo-prs"
  | "create-pr"
  | "update-pr"
  | "respond-pr"
  | "merge-pr"
  | "review-pr"
  | "ci-logs"
  | "ci-rerun"
  | "browser"
  | "device"
  | "html-preview"
  | "html-render"
  | "send-to-user"
  | "memory"
  | "status-update"
  | "feedback"
  | "tool-search"
  | "job-run"
  | "job-read";

export interface T3McpToolDefinition {
  readonly displayName: string;
  readonly labels: readonly [action: string, running: string, completed: string, detail: string];
  readonly icon: "iglo-code" | "browser" | "device" | "pull-request";
  readonly summaryAction: T3McpToolSummaryAction;
}

function tool(
  labels: T3McpToolDefinition["labels"],
  summaryAction: T3McpToolSummaryAction,
  icon: T3McpToolDefinition["icon"] = "iglo-code",
  displayName = `${labels[0]} ${labels[3]}`,
): T3McpToolDefinition {
  return { displayName, labels, icon, summaryAction };
}

// Codex registers "iglo-code-direct" for T3 tools kept out of Code Mode.
const T3_MCP_SERVER_ALIASES = new Set([
  "iglo-code",
  "iglo_code",
  "iglocode",
  "iglo-code-direct",
  "iglo_code_direct",
]);

// `server: null` removes the server, so that call reads as a removal.
const MCP_SERVER_REMOVE = tool(
  ["Remove", "Removing", "Removed", "an MCP server"],
  "mcp-server-remove",
);

const PULL_REQUEST_SEARCH = tool(
  ["Search", "Searching", "Searched", "pull requests"],
  "search-repo-prs",
  "pull-request",
);

const T3_MCP_TOOL_DEFINITIONS = {
  link_pull_request: tool(
    ["Link", "Linking", "Linked", "a pull request"],
    "link-pr",
    "pull-request",
  ),
  link_pull_requests: tool(
    ["Link", "Linking", "Linked", "pull requests"],
    "link-pr",
    "pull-request",
  ),
  unlink_pull_request: tool(
    ["Unlink", "Unlinking", "Unlinked", "a pull request"],
    "unlink-pr",
    "pull-request",
  ),
  unlink_pull_requests: tool(
    ["Unlink", "Unlinking", "Unlinked", "pull requests by state"],
    "unlink-pr",
    "pull-request",
  ),
  list_thread_pull_requests: tool(
    ["Check", "Checking", "Checked", "linked pull requests"],
    "list-prs",
    "pull-request",
  ),
  watch_pull_request: tool(
    ["Watch", "Watching", "Watching", "a pull request"],
    "watch-pr",
    "pull-request",
  ),
  unwatch_pull_request: tool(
    ["Stop watching", "Unwatching", "Stopped watching", "a pull request"],
    "unwatch-pr",
    "pull-request",
  ),
  write_pull_request_guides: tool(
    ["Write", "Writing", "Started writing", "review guides"],
    "write-pr-guides",
    "pull-request",
  ),
  read_pull_request_guide: tool(
    ["Read", "Reading", "Read", "a review guide"],
    "read-pr-guide",
    "pull-request",
  ),
  list_issues: tool(["List", "Listing", "Listed", "issues"], "list-issues"),
  read_issue: tool(["Read", "Reading", "Read", "an issue"], "read-issue"),
  create_issue: tool(["File", "Filing", "Filed", "an issue"], "create-issue"),
  comment_on_issue: tool(
    ["Comment on", "Commenting on", "Commented on", "an issue"],
    "comment-issue",
  ),
  set_issue_state: tool(["Change", "Changing", "Changed", "an issue's state"], "set-issue-state"),
  link_issue: tool(["Link", "Linking", "Linked", "an issue"], "link-issue"),
  unlink_issue: tool(["Unlink", "Unlinking", "Unlinked", "an issue"], "unlink-issue"),
  list_thread_issues: tool(["Check", "Checking", "Checked", "linked issues"], "list-thread-issues"),
  pull_request_read: tool(["Read", "Reading", "Read", "a pull request"], "read-pr", "pull-request"),
  pull_request_list: tool(
    ["List", "Listing", "Listed", "pull requests"],
    "list-repo-prs",
    "pull-request",
  ),
  pull_request_create: tool(
    ["Open", "Opening", "Opened", "a pull request"],
    "create-pr",
    "pull-request",
  ),
  pull_request_update: tool(
    ["Update", "Updating", "Updated", "a pull request"],
    "update-pr",
    "pull-request",
  ),
  pull_request_respond: tool(
    ["Respond", "Responding", "Responded", "on a pull request"],
    "respond-pr",
    "pull-request",
  ),
  pull_request_review: tool(
    ["Review", "Reviewing", "Reviewed", "a pull request"],
    "review-pr",
    "pull-request",
  ),
  ci_logs: tool(["Read", "Reading", "Read", "CI logs"], "ci-logs", "pull-request"),
  ci_rerun: tool(["Re-run", "Re-running", "Re-ran", "CI"], "ci-rerun", "pull-request"),
  pull_request_merge: tool(
    ["Merge", "Merging", "Merged", "a pull request"],
    "merge-pr",
    "pull-request",
  ),
  orchestrator_capabilities: tool(
    ["Get", "Getting", "Got", "orchestration capabilities"],
    "capabilities",
  ),
  delegate_task: tool(["Delegate", "Delegating", "Delegated", "a child task"], "delegate"),
  task_status: tool(["Get", "Getting", "Got", "delegated task status"], "task-status"),
  task_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a delegated task"],
    "task-cancel",
  ),
  schedule_task: tool(["Schedule", "Scheduling", "Scheduled", "a task"], "schedule-create"),
  list_scheduled_tasks: tool(["List", "Listing", "Listed", "scheduled tasks"], "schedule-list"),
  update_scheduled_task: tool(
    ["Update", "Updating", "Updated", "a scheduled task"],
    "schedule-update",
  ),
  move_scheduled_task: tool(["Move", "Moving", "Moved", "a scheduled task"], "schedule-update"),
  delete_scheduled_task: tool(
    ["Delete", "Deleting", "Requested deletion of", "a scheduled task"],
    "schedule-delete",
  ),
  request_secret: tool(["Ask for", "Asking for", "Asked for", "a secret"], "secret-request"),
  create_threads: tool(["Create", "Creating", "Created", "iglo.code threads"], "thread-create"),
  thread_start: tool(["Start", "Starting", "Started", "a iglo.code thread"], "thread-create"),
  thread_list: tool(["List", "Listing", "Listed", "iglo.code threads"], "thread-list"),
  thread_read: tool(["Read", "Reading", "Read", "a iglo.code thread"], "thread-read"),
  thread_send: tool(["Send", "Sending", "Sent", "to a iglo.code thread"], "thread-send"),
  thread_wait: tool(["Wait", "Waiting", "Waited", "for a iglo.code thread"], "thread-wait"),
  workflow_stop: tool(["Stop", "Stopping", "Requested a stop for", "a workflow"], "workflow-stop"),
  workflow_turn_recover: tool(["Check", "Checking", "Checked", "workflow recovery"], "thread-wait"),
  background_wait: tool(["Update", "Updating", "Updated", "background waits"], "background-wait"),
  thread_interrupt: tool(
    ["Interrupt", "Interrupting", "Requested an interrupt of", "a iglo.code thread"],
    "thread-interrupt",
  ),
  thread_force_stop: tool(
    ["Interrupt", "Interrupting", "Requested an interrupt of", "a iglo.code thread"],
    "thread-interrupt",
  ),
  worktree_handoff: tool(
    ["Hand off", "Handing off", "Handed off", "thread to a git worktree"],
    "worktree-handoff",
  ),
  worktree_status: tool(["Get", "Getting", "Got", "thread worktree status"], "worktree-status"),
  preview_status: tool(["Get", "Getting", "Got", "preview browser status"], "browser", "browser"),
  preview_open: tool(
    ["Open", "Opening", "Opened", "a page in the preview browser"],
    "browser",
    "browser",
  ),
  preview_navigate: tool(
    ["Navigate", "Navigating", "Navigated", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_dialog: tool(
    ["Respond", "Responding", "Responded", "to a preview browser dialog"],
    "browser",
    "browser",
  ),
  preview_snapshot: tool(
    ["Take a snapshot of", "Taking a snapshot of", "Took a snapshot of", "the preview page"],
    "browser",
    "browser",
    "Snapshot the preview page",
  ),
  preview_act: tool(["Use", "Using", "Used", "the preview browser"], "browser", "browser"),
  preview_click: tool(
    ["Click", "Clicking", "Clicked", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_press: tool(
    ["Press", "Pressing", "Pressed", "a key in the preview browser"],
    "browser",
    "browser",
  ),
  preview_type: tool(["Type", "Typing", "Typed", "in the preview browser"], "browser", "browser"),
  preview_hover: tool(
    ["Hover", "Hovering", "Hovered", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_select: tool(
    ["Choose", "Choosing", "Chose", "an option in the preview browser"],
    "browser",
    "browser",
  ),
  preview_drag: tool(
    ["Drag", "Dragging", "Dragged", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_upload: tool(
    ["Upload", "Uploading", "Uploaded", "files to the preview browser"],
    "browser",
    "browser",
  ),
  preview_scroll: tool(
    ["Scroll", "Scrolling", "Scrolled", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_resize: tool(
    ["Resize", "Resizing", "Resized", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_evaluate: tool(
    ["Evaluate", "Evaluating", "Evaluated", "script in the preview browser"],
    "browser",
    "browser",
  ),
  preview_wait_for: tool(
    ["Wait", "Waiting", "Waited", "for the preview page"],
    "browser",
    "browser",
  ),
  preview_set_appearance: tool(
    ["Set", "Setting", "Set", "preview browser appearance"],
    "browser",
    "browser",
  ),
  preview_recording_start: tool(
    ["Start", "Starting", "Started", "recording the preview browser"],
    "browser",
    "browser",
  ),
  preview_recording_stop: tool(
    ["Stop", "Stopping", "Stopped", "recording the preview browser"],
    "browser",
    "browser",
  ),
  device_list: tool(["List", "Listing", "Listed", "simulators and emulators"], "device", "device"),
  device_open: tool(
    ["Open", "Opening", "Opened", "a device in the Device panel"],
    "device",
    "device",
  ),
  device_screenshot: tool(
    ["Take a screenshot of", "Taking a screenshot of", "Took a screenshot of", "the device"],
    "device",
    "device",
  ),
  device_close: tool(["Close", "Closing", "Closed", "a device"], "device", "device"),
  run_scheduled_task_now: tool(
    ["Run", "Running", "Requested a run of", "a scheduled task"],
    "schedule-run",
  ),
  queue: tool(["Manage", "Managing", "Managed", "queued messages"], "queue-edit"),
  pending_request: tool(["Handle", "Handling", "Handled", "pending questions"], "question-respond"),
  workflow: tool(["Use", "Using", "Used", "workflow runs"], "thread-send"),
  submit_output: tool(["Submit", "Submitting", "Submitted", "the result"], "thread-send"),
  queue_list: tool(["List", "Listing", "Listed", "queued messages"], "queue-list"),
  queue_read: tool(["Read", "Reading", "Read", "a queued message"], "queue-read"),
  queue_edit: tool(["Edit", "Editing", "Edited", "a queued message"], "queue-edit"),
  queue_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a queued run"],
    "queue-cancel",
  ),
  queue_reorder: tool(["Reorder", "Reordering", "Reordered", "a queued run"], "queue-reorder"),
  queue_promote_to_steer: tool(
    ["Steer with", "Steering with", "Requested steering with", "a queued message"],
    "queue-steer",
  ),
  pending_request_list: tool(["List", "Listing", "Listed", "pending questions"], "question-list"),
  pending_request_read: tool(["Read", "Reading", "Read", "pending questions"], "question-read"),
  pending_request_respond: tool(
    ["Answer", "Answering", "Answered", "pending questions"],
    "question-respond",
  ),
  thread_configuration: tool(
    ["Read", "Reading", "Read", "thread configuration"],
    "thread-configuration",
  ),
  thread_configure: tool(["Use", "Using", "Used", "thread model settings"], "thread-configure"),
  thread_transfer: tool(["Use", "Using", "Used", "thread transfers"], "thread-fork"),
  thread_fork: tool(["Fork", "Forking", "Requested a fork of", "this thread"], "thread-fork"),
  thread_merge_back: tool(
    ["Merge", "Merging", "Requested a merge of", "thread context"],
    "thread-merge",
  ),
  thread_search: tool(["Search", "Searching", "Searched", "thread content"], "thread-search"),
  thread_transfers: tool(["Read", "Reading", "Read", "thread transfers"], "thread-transfers"),
  thread_organize: tool(["Organize", "Organizing", "Organized", "a thread"], "thread-organize"),
  captain_thread: tool(["Take over", "Taking over", "Took over", "a thread"], "thread-organize"),
  captain_thread_give_back: tool(
    ["Give back", "Giving back", "Gave back", "a thread"],
    "thread-organize",
  ),
  thread_group: tool(["Organize", "Organizing", "Organized", "a thread"], "thread-organize"),
  thread_update: tool(
    ["Update", "Updating", "Updated", "iglo.code thread metadata"],
    "thread-update",
  ),
  worktree_list: tool(["List", "Listing", "Listed", "workspace branches"], "worktree-list"),
  thread_desktop: tool(["Use", "Using", "Used", "a private Linux desktop"], "device"),
  preview_list: tool(["List", "Listing", "Listed", "preview tabs"], "browser", "browser"),
  preview_close: tool(["Close", "Closing", "Closed", "a preview tab"], "browser", "browser"),
  environment_read: tool(
    ["Read", "Reading", "Read", "environment preferences"],
    "environment-read",
  ),
  thread_handoff: tool(
    ["Ask", "Asking", "Asked", "to move this thread to another environment"],
    "thread-update",
  ),
  environment_links: tool(
    ["List", "Listing", "Listed", "linked environments"],
    "environment-links",
  ),
  environment_link: tool(
    ["Ask to link", "Asking to link", "Asked to link", "an environment"],
    "environment-link",
  ),
  environment_unlink: tool(
    ["Forget", "Forgetting", "Forgot", "a linked environment"],
    "environment-unlink",
  ),
  environment_preferences_update: tool(
    ["Update", "Updating", "Updated", "environment preferences"],
    "environment-update",
  ),
  bot_card_post: tool(["Post", "Posting", "Posted", "a bot card"], "thread-update"),
  bot_card_resolve: tool(["Resolve", "Resolving", "Resolved", "a bot card"], "thread-update"),
  bot_thread_update: tool(["Update", "Updating", "Updated", "a bot thread"], "thread-update"),
  widget_set: tool(["Set", "Setting", "Set", "a Home Screen widget"], "widget-set"),
  widget_list: tool(["List", "Listing", "Listed", "Home Screen widgets"], "widget-list"),
  widget_delete: tool(["Delete", "Deleting", "Deleted", "a Home Screen widget"], "widget-delete"),
  thread_usage: tool(["Read", "Reading", "Read", "thread usage"], "thread-read"),
  theme_read: tool(["Read", "Reading", "Read", "themes"], "theme-read"),
  theme_set: tool(["Set", "Setting", "Set", "the theme"], "theme-set"),
  mcp_servers_read: tool(["List", "Listing", "Listed", "MCP servers"], "mcp-server-list"),
  mcp_server_update: tool(["Set up", "Setting up", "Set up", "an MCP server"], "mcp-server-update"),
  job_run: tool(["Queue", "Queuing", "Queued", "a job"], "job-run"),
  job: tool(["Check", "Checking", "Checked", "jobs"], "job-read"),
  provider_fleet: tool(
    ["Check", "Checking", "Checked", "providers across environments"],
    "provider-fleet",
  ),
  provider_status: tool(["Check", "Checking", "Checked", "providers"], "provider-status"),
  provider_install: tool(
    ["Manage", "Managing", "Managed", "a provider runtime"],
    "provider-install",
  ),
  provider_sign_in: tool(["Run", "Running", "Ran", "a provider sign-in"], "provider-sign-in"),
  thread_launch: tool(["Launch", "Launching", "Launched", "a project thread"], "thread-create"),
  thread_import: tool(
    ["Import", "Importing", "Imported", "a thread from another environment"],
    "thread-create",
  ),
  thread_delegation_claims: tool(
    ["Update", "Updating", "Updated", "iglo.code thread metadata"],
    "thread-update",
  ),
  thread_captain_claim: tool(
    ["Update", "Updating", "Updated", "iglo.code thread metadata"],
    "thread-update",
  ),
  project_list: tool(["List", "Listing", "Listed", "projects"], "project-list"),
  project_read: tool(["Read", "Reading", "Read", "a project"], "project-read"),
  project_create: tool(["Register", "Registering", "Registered", "a project"], "project-create"),
  project_update: tool(["Update", "Updating", "Updated", "a project"], "project-update"),
  project_delete: tool(["Delete", "Deleting", "Deleted", "a project"], "project-delete"),
  project_clone: tool(["Clone", "Cloning", "Cloned", "a repository"], "project-clone"),
  attachment_prepare_upload: tool(
    ["Prepare", "Preparing", "Prepared", "an attachment upload"],
    "attachment-prepare",
  ),
  attachment_discard: tool(
    ["Discard", "Discarding", "Discarded", "a pending attachment"],
    "attachment-discard",
  ),
  thread_send_attachments: tool(["Send", "Sending", "Sent", "attachments"], "attachment-send"),
  html_preview: tool(["Preview", "Previewing", "Previewed", "an HTML page"], "html-preview"),
  html_render: tool(["Render", "Rendering", "Rendered", "an HTML page"], "html-render"),
  send_to_user: tool(["Send", "Sending", "Sent", "a message"], "send-to-user"),
  message_user: tool(["Send", "Sending", "Sent", "a message"], "send-to-user"),
  user_status_update: tool(["Update", "Updating", "Updated", "its status"], "status-update"),
  memory_search: tool(["Search", "Searching", "Searched", "project memory"], "memory"),
  memory_get: tool(["Read", "Reading", "Read", "memory passages"], "memory"),
  memory_status: tool(["Check", "Checking", "Checked", "project memory"], "memory"),
  memory_prepare: tool(["Prepare", "Preparing", "Prepared", "project memory"], "memory"),
  feedback: tool(["Write", "Writing", "Wrote", "T3 feedback"], "feedback"),
  tool_search: tool(["Search", "Searching", "Searched", "T3 tools"], "tool-search"),
} satisfies Record<string, T3McpToolDefinition>;

/** Every T3 MCP tool with row and summary copy; the server type-checks its toolkits against it. */
export type T3McpToolId = keyof typeof T3_MCP_TOOL_DEFINITIONS;

const T3_MCP_TOOLS: Readonly<Record<string, T3McpToolDefinition>> = T3_MCP_TOOL_DEFINITIONS;

export const T3_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(T3_MCP_TOOLS));

/**
 * A known tool's current name for any spelling a transcript can hold: the upstream `t3_` prefix
 * and the fork's former `iglo-code_` prefix (and its `iglo_code_` form for providers that reject
 * hyphens), persisted before tools took bare names.
 */
export function canonicalT3McpToolName(name: string): string | null {
  if (Object.hasOwn(T3_MCP_TOOLS, name)) return name;
  const legacy = /^(?:t3|iglo[-_]code)_(?<rest>.+)$/i.exec(name)?.groups?.rest;
  return legacy !== undefined && Object.hasOwn(T3_MCP_TOOLS, legacy) ? legacy : null;
}

function normalizeT3McpToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

// Timelines resolve every work row's tool name on each update; names repeat across updates.
// ACP titles can carry whole commands, so long labels are parsed but not kept.
const toolNameCache = new Map<string, string | null>();
const TOOL_NAME_CACHE_LIMIT = 10_000;
const TOOL_NAME_CACHE_MAX_KEY_LENGTH = 256;

function resolveT3McpToolName(value: string): string | null {
  if (value.length > TOOL_NAME_CACHE_MAX_KEY_LENGTH) return parseT3McpToolName(value);
  const cached = toolNameCache.get(value);
  if (cached !== undefined) return cached;
  const name = parseT3McpToolName(value);
  if (toolNameCache.size >= TOOL_NAME_CACHE_LIMIT) toolNameCache.clear();
  toolNameCache.set(value, name);
  return name;
}

// ACP tool prefixes vary; match loosely but require a known display-name entry.
function parseT3McpToolName(value: string): string | null {
  const label = normalizeT3McpToolLabel(value);
  const mcpMatch = /^mcp__(?<server>.+?)__(?<tool>.+)$/i.exec(label);
  if (mcpMatch?.groups) {
    const { server, tool } = mcpMatch.groups;
    return server !== undefined &&
      tool !== undefined &&
      T3_MCP_SERVER_ALIASES.has(server.toLowerCase())
      ? canonicalT3McpToolName(tool)
      : null;
  }

  const namespaceMatch =
    /^(?<server>iglo[-_]code[-_]direct|iglo-code|iglo_code|iglocode)(?:[.:/]|\s*·\s*)(?<tool>.+)$/i.exec(
      label,
    );
  if (namespaceMatch?.groups) {
    return canonicalT3McpToolName(namespaceMatch.groups.tool ?? "");
  }

  const bare = canonicalT3McpToolName(label);
  if (bare !== null) return bare;
  const prefixed = /^(?:mcp[-_]{1,2})?iglo[-_ ]?code(?:__|[-_.:/ ])(?<tool>.+)$/i.exec(label);
  const candidate = prefixed?.groups?.tool;
  const stripped = candidate === undefined ? null : canonicalT3McpToolName(candidate);
  if (stripped !== null) return stripped;
  // OpenCode 2 thread prefixes can contain underscores; choose the longest known tool-name suffix.
  return /^iglo-code-/i.test(label) ? matchT3McpToolSuffix(label, "_") : null;
}

/**
 * The longest known tool the name ends with. Legacy prefixed spellings end with the bare name too.
 * `boundary` is the one character that must precede the tool; by default any non-alphanumeric does.
 */
export function matchT3McpToolSuffix(name: string, boundary?: string): string | null {
  let longest: string | null = null;
  for (const tool of T3_MCP_TOOL_NAMES) {
    if (tool.length <= (longest?.length ?? 0) || !name.endsWith(tool)) continue;
    const before = name.charAt(name.length - tool.length - 1);
    const matches =
      name.length === tool.length ||
      (boundary === undefined ? !/[A-Za-z0-9]/.test(before) : before === boundary);
    if (matches) longest = tool;
  }
  return longest;
}

export function isT3McpServerName(server: string): boolean {
  return T3_MCP_SERVER_ALIASES.has(server.toLowerCase());
}

export function resolveT3McpToolId(toolName: string | null | undefined): string | null {
  const name = toolName == null ? null : resolveT3McpToolName(toolName);
  return name !== null && Object.hasOwn(T3_MCP_TOOLS, name) ? name : null;
}

type SummaryInput = Readonly<Record<string, unknown>>;

const asSummaryInput = (input: unknown): SummaryInput | undefined =>
  typeof input === "object" && input !== null ? (input as SummaryInput) : undefined;

/** Action tools present each call as the single-purpose tool its action replaced. */
const ACTION_TOOLS: Readonly<Record<string, (action: string) => string | undefined>> = {
  preview_act: (action) => `preview_${action}`,
  captain_thread: (action) => `captain_thread_${action}`,
  queue: (action) => `queue_${action}`,
  pending_request: (action) => `pending_request_${action}`,
  thread_transfer: (action) =>
    ({
      fork: "thread_fork",
      merge_back: "thread_merge_back",
      status: "thread_transfers",
    })[action],
};

/** Pass the call's input so an action tool resolves to the labels and summary of its action. */
export function resolveT3McpToolDefinition(
  toolName: string | null | undefined,
  input?: unknown,
): T3McpToolDefinition | null {
  const name = toolName == null ? null : resolveT3McpToolName(toolName);
  if (name === null || !Object.hasOwn(T3_MCP_TOOLS, name)) return null;
  const fields = asSummaryInput(input);
  if (name === "pull_request_list") {
    const query = fields?.query ?? asSummaryInput(fields?.args)?.query;
    if (typeof query === "string" && query.trim() !== "") return PULL_REQUEST_SEARCH;
  }
  if (name === "mcp_server_update" && fields?.server === null) return MCP_SERVER_REMOVE;
  if (
    name === "thread_configure" &&
    fields &&
    (fields.modelSelection ?? asSummaryInput(fields.args)?.modelSelection) === undefined
  ) {
    return T3_MCP_TOOLS.thread_configuration!;
  }
  if (
    name === "schedule_task" &&
    ((fields?.scheduledTaskId ?? asSummaryInput(fields?.args)?.scheduledTaskId) != null ||
      (fields?.truncated === true && fields.scheduledTaskUpdate === true))
  ) {
    return T3_MCP_TOOLS.update_scheduled_task!;
  }
  const action = fields?.action;
  const actionTool = typeof action === "string" ? ACTION_TOOLS[name]?.(action) : undefined;
  return actionTool !== undefined && Object.hasOwn(T3_MCP_TOOLS, actionTool)
    ? T3_MCP_TOOLS[actionTool]!
    : T3_MCP_TOOLS[name]!;
}

export function resolveT3McpSummaryAction(
  toolName: string | null | undefined,
  input: unknown,
): T3McpToolSummaryAction | null {
  return resolveT3McpToolDefinition(toolName, input)?.summaryAction ?? null;
}

export function resolveT3McpToolPresentation(
  toolName: string | null | undefined,
  input?: unknown,
): T3McpToolPresentation | null {
  const definition = resolveT3McpToolDefinition(toolName, input);
  return definition === null ? null : { displayName: definition.displayName, logo: "iglo-code" };
}
