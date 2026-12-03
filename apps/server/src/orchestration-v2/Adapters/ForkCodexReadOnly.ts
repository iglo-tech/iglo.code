/**
 * Fork: what a read-only (consultation) thread turns off in Codex beyond its read-only sandbox.
 * Codex runs MCP tool calls, apps, and hooks outside the sandbox, and approval `never` runs them
 * without asking, so every native MCP server but iglo.code's is disabled by name and the
 * features that act or spawn agents are off.
 */
import type * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

/** Codex's own agents, apps (connectors), plugins, hooks, browsers, and web search. */
const READ_ONLY_THREAD_CONFIG = {
  "features.multi_agent": false,
  "features.multi_agent_v2": false,
  "features.apps": false,
  "features.plugins": false,
  "features.remote_plugin": false,
  "features.hooks": false,
  "features.browser_use": false,
  "features.browser_use_external": false,
  "features.in_app_browser": false,
  "features.computer_use": false,
  "features.image_generation": false,
  // `tool_suggest` itself is a struct in Codex config; the feature flag is the switch.
  "features.tool_suggest": false,
  web_search: "disabled",
} as const;

export interface CodexMcpServerNames {
  /** Servers Codex starts per thread; each gets the thread id in its env. */
  readonly stdio: ReadonlyArray<string>;
  /** Every server a config key can name. */
  readonly all: ReadonlyArray<string>;
  /** Names with a dot: Codex splits config keys on every dot, so no key can disable them. */
  readonly unaddressable: ReadonlyArray<string>;
}

export const EMPTY_CODEX_MCP_SERVER_NAMES: CodexMcpServerNames = {
  stdio: [],
  all: [],
  unaddressable: [],
};

/** Server names in a `config/read` config's `mcp_servers`, minus the ones iglo.code registers. */
export const codexMcpServerNames = (
  mcpServers: unknown,
  stdio: ReadonlyArray<string>,
  ownServers: ReadonlySet<string>,
): CodexMcpServerNames => {
  const names =
    mcpServers === null || typeof mcpServers !== "object"
      ? []
      : Object.keys(mcpServers).filter((name) => !ownServers.has(name));
  return {
    stdio,
    all: names.filter((name) => !name.includes(".")),
    unaddressable: names.filter((name) => name.includes(".")),
  };
};

export const isReadOnly = (
  mcpSession: Pick<McpProviderSession.McpProviderSessionConfig, "readOnly"> | undefined,
  runtimePolicy: Pick<ProviderAdapter.ProviderAdapterV2RuntimePolicy, "readOnly"> | undefined,
): boolean => mcpSession?.readOnly === true || runtimePolicy?.readOnly === true;

/** Native servers a thread's config names, which must stay defined while it is loaded. */
export const overriddenMcpServers = (
  servers: CodexMcpServerNames,
  readOnly: boolean,
): ReadonlyArray<string> =>
  readOnly ? [...new Set([...servers.stdio, ...servers.all])] : servers.stdio;

/** Config keys a read-only thread adds to its thread config. */
export const readOnlyThreadConfig = (
  servers: CodexMcpServerNames,
): Readonly<Record<string, string | boolean>> => ({
  ...READ_ONLY_THREAD_CONFIG,
  ...Object.fromEntries(servers.all.map((name) => [`mcp_servers.${name}.enabled`, false])),
});

/** Whether a loaded read-only thread must reload before its config disables exactly `current`. */
export const needsReload = (
  pinned: ReadonlySet<string> | undefined,
  current: ReadonlyArray<string>,
): boolean =>
  pinned === undefined ||
  pinned.size !== current.length ||
  current.some((name) => !pinned.has(name));

/** Why a read-only turn cannot run, if a native server may still be on. */
export const readOnlyRefusal = (servers: CodexMcpServerNames | undefined): string | undefined =>
  servers === undefined
    ? "Codex config could not be read, so its MCP servers cannot be turned off for this read-only thread. Try again."
    : servers.unaddressable.length === 0
      ? undefined
      : `A read-only thread cannot run while Codex config defines MCP servers whose names contain a dot (${servers.unaddressable.join(", ")}): Codex cannot disable them per thread. Rename them in config.toml.`;
