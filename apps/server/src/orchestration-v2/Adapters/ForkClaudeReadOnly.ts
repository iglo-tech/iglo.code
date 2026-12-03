/**
 * Fork: what a read-only (consultation) thread turns off in Claude beyond its Read/Glob/Grep
 * toolset. The project's and local settings can add MCP servers, allow rules, and hooks that run
 * shell commands, so only the user's settings load (they hold auth), only iglo.code's MCP server
 * runs, reads stay in the working folder, and every non-managed hook is off.
 */
import type { ClaudeAgentSdkQueryOptions } from "./ClaudeAdapterV2.ts";

/** Launch arguments that would widen tools, reads, settings, MCP servers, or the permission mode. */
const READ_ONLY_DROPPED_LAUNCH_ARGS: ReadonlySet<string> = new Set([
  "tools",
  "allowedTools",
  "allowed-tools",
  "disallowedTools",
  "disallowed-tools",
  "add-dir",
  "settings",
  "setting-sources",
  "plugin-dir",
  "agent",
  "agents",
  "mcp-config",
  "permission-mode",
  "permission-prompt-tool",
  "dangerously-skip-permissions",
  "allow-dangerously-skip-permissions",
]);

/** Flag-settings keys kept: iglo.code's env, thinking summaries, and skill switches. */
const READ_ONLY_KEPT_SETTINGS: ReadonlySet<string> = new Set([
  "env",
  "showThinkingSummaries",
  "skillOverrides",
]);

export const restrictQueryOptions = (
  options: ClaudeAgentSdkQueryOptions,
  t3McpServer: string,
): ClaudeAgentSdkQueryOptions => {
  const {
    allowDangerouslySkipPermissions: _skip,
    plugins: _plugins,
    additionalDirectories: _directories,
    extraArgs: launchArgs,
    settings,
    ...rest
  } = options;
  const t3 = options.mcpServers?.[t3McpServer];
  const extraArgs = Object.fromEntries(
    Object.entries(launchArgs ?? {}).filter(([name]) => !READ_ONLY_DROPPED_LAUNCH_ARGS.has(name)),
  );
  // A settings file path cannot be filtered, so it is dropped with everything it would set.
  const keptSettings =
    settings === undefined || typeof settings === "string"
      ? undefined
      : Object.fromEntries(
          Object.entries(settings).filter(([key]) => READ_ONLY_KEPT_SETTINGS.has(key)),
        );
  return {
    ...rest,
    permissionMode: "dontAsk",
    settingSources: ["user"],
    strictMcpConfig: true,
    mcpServers: t3 === undefined ? {} : { [t3McpServer]: t3 },
    // The embedder tier binds this as allowManagedHooksOnly: an administrator's hooks still run.
    managedSettings: { ...options.managedSettings, disableAllHooks: true },
    ...(keptSettings === undefined || Object.keys(keptSettings).length === 0
      ? {}
      : { settings: keptSettings }),
    ...(Object.keys(extraArgs).length === 0 ? {} : { extraArgs }),
  };
};
