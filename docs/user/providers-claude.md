# Claude

Choose **Set up** on Welcome or **Settings → Providers → Claude Code**. iglo.code installs Claude Code with Anthropic's installer if it is missing. Choose **Claude subscription** or **Anthropic Console** and sign in at claude.ai. For a remote host paste the returned code into iglo.code. Alternatively run `claude auth login` there.

## Multiple accounts and presets

Isolate separate Claude accounts or router presets with distinct `CLAUDE_CONFIG_DIR` directories:

```bash
mkdir -p ~/.claude_personal
CLAUDE_CONFIG_DIR=~/.claude_personal claude auth login
```

Add a second Claude instance with **Add provider** in **Settings → Providers**, pointing **Config folder** to `~/.claude_personal` (leave empty for the default directory). Always use `CLAUDE_CONFIG_DIR` rather than `HOME` so system keychain paths stay intact.

- Existing threads can switch between Claude instances. The Claude session resumes when both instances use the same config directory or link to the same `projects` folder. Otherwise a new session starts with the thread's history handed over.
- Put API keys and endpoint overrides in **Environment variables** (not **Launch arguments**).
- Paths in `--settings` and `--append-system-prompt-file` expand `~` to the server's home directory; other relative paths resolve from the thread's workspace.

## Compact long conversations

Send `/compact` or set **Auto-compact after** on the instance.

**Settings → Providers → Advanced → Compact idle threads** covers threads over 200k tokens. Each instance can override it:

- **Before the cache expires (beta)**, the default, compacts an idle thread shortly before Claude's prompt cache expires. If it misses the window, it works like the next option.
- **When you return** shows a **Compact** chip beside Send. Switch it to **Keep** to send the full history.
- **Never** disables idle and scheduled compaction.

After a scheduled task, iglo.code compacts right away if the next run in that conversation comes after the cache expires.

Other providers follow **Before the cache expires**, **Never** and the scheduled-task rule when iglo.code knows their cache lasts at least 30 minutes: Codex signed in with ChatGPT (about an hour) or an OpenAI API key (30 minutes), and DeepSeek through OpenCode Go (about an hour).

**Compact long threads** in the same section compacts any idle thread, on any provider, once its context reaches a share of the model's window (78% by default). A provider that can't compact continues in a fresh session with a summary, shown as **Context rotation** and **Recovered context**. Providers that don't report their context window are skipped.

**Settings → Labs → Background compaction** can use tokens even for unused summaries. Set `"precomputeCompactionEnabled": false` in Claude settings to skip them.

## Steering

When you steer, iglo.code asks Claude to move shell commands and subagents to the background so it can read your message while they continue. Other tool calls may need to finish first. The message shows as unread until Claude reads it.

## Skills and MCP sign-in

Use `$` for skills from `<CLAUDE_CONFIG_DIR>/skills`, project `.claude/skills` or plugins. The config directory wins name conflicts. Send `disable-model-invocation` skills one per message. Claude expands only the last skill you mention.

To show Claude's task lists in threads, add `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` to the instance's **Environment variables**.

For connectors added on claude.ai, sign in on claude.ai. Other MCP servers that need you show under **Needs attention** in **Settings → Tools**. Choose **Sign in**, approve in the browser and paste the redirect into **Finish sign-in**.

## Claude in Chrome

Install [Claude in Chrome](https://code.claude.com/docs/en/chrome) on the host and sign in to the same direct Anthropic account. New sessions can use your signed-in browser. API keys, setup tokens, Bedrock, Vertex and some organizations don't support it.

If detection fails add `--chrome` to **Launch arguments**. To disable, replace it with `--no-chrome` and restart the session, or set `CLAUDE_CODE_ENABLE_CFC=0` in **Environment variables**. **Agent browser access** only controls automatic enablement.

## OpenRouter and local routers

Create a separate Claude instance with its own config directory (e.g. `~/.claude_openrouter`, after running `/logout` if it had a cached Anthropic login) and set **Environment variables**:

| Variable               | Value                                    |
| ---------------------- | ---------------------------------------- |
| `ANTHROPIC_BASE_URL`   | `https://openrouter.ai/api`              |
| `ANTHROPIC_AUTH_TOKEN` | Your OpenRouter API key (mark Sensitive) |
| `ANTHROPIC_API_KEY`    | Explicitly empty                         |

Add unlisted OpenRouter models via **Add custom model** in the instance settings. See the [OpenRouter Claude Code guide](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration) or [Claude Code Router](https://github.com/musistudio/claude-code-router) for local router setup.

**CLIProxyAPI**: To keep Claude's prompt cache working through a [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) hub:

1. Add `iglo-code` to `upstream.claude.header-defaults.native-entrypoints` in the hub's config. Without it, the hub rewrites iglo.code's requests, and a thread can write most of its conversation to the cache again.
2. Then add `ENABLE_PROMPT_CACHING_1H=1` to the Claude instance's **Environment variables**. Without it, the cache lasts 5 minutes instead of 1 hour.
