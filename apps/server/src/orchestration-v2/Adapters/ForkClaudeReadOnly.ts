/**
 * Fork: what a read-only (consultation) thread turns off in Claude beyond its Read/Glob/Grep
 * toolset. The project's and local settings can add MCP servers, allow rules, and hooks that run
 * shell commands, so only the user's settings load (they hold auth), only iglo.code's MCP server
 * runs, and every non-managed hook is off.
 */
import type { ClaudeAgentSdkQueryOptions } from "./ClaudeAdapterV2.ts";

/** Launch arguments that would add MCP servers, settings sources, or a permission mode back. */
const READ_ONLY_DROPPED_LAUNCH_ARGS: ReadonlySet<string> = new Set([
  "mcp-config",
  "setting-sources",
  "permission-mode",
  "dangerously-skip-permissions",
  "allow-dangerously-skip-permissions",
]);

export const restrictQueryOptions = (
  options: ClaudeAgentSdkQueryOptions,
  t3McpServer: string,
): ClaudeAgentSdkQueryOptions => {
  const {
    allowDangerouslySkipPermissions: _skip,
    plugins: _plugins,
    extraArgs: launchArgs,
    ...rest
  } = options;
  const t3 = options.mcpServers?.[t3McpServer];
  const extraArgs = Object.fromEntries(
    Object.entries(launchArgs ?? {}).filter(([name]) => !READ_ONLY_DROPPED_LAUNCH_ARGS.has(name)),
  );
  return {
    ...rest,
    permissionMode: "dontAsk",
    settingSources: ["user"],
    strictMcpConfig: true,
    mcpServers: t3 === undefined ? {} : { [t3McpServer]: t3 },
    // The embedder tier binds this as allowManagedHooksOnly: an administrator's hooks still run.
    managedSettings: { ...options.managedSettings, disableAllHooks: true },
    ...(Object.keys(extraArgs).length === 0 ? {} : { extraArgs }),
  };
};
