# Claude

iglo.code uses Claude Code's login and configuration. Start with the default provider
for one account; [provider setup](./install.md#providers) covers installation and
shared provider settings.

## Set up Claude Code

Click **Set up** next to Claude Code on the Welcome page, or open Claude Code in
**Settings → Providers**. iglo.code installs Claude Code with Anthropic's installer
if it is missing, then starts Claude Code's own sign-in at claude.ai in your
browser; iglo.code never asks for your Claude password. Choose **Claude
subscription** or **Anthropic Console**. Signing in from another device shows a
code on claude.ai: paste it into iglo.code. You can still run `claude auth login`
yourself, or choose **Do it in a terminal instead**.

## Separate accounts or configurations

Use a separate Claude config directory for each account. This also works for named
presets that need different Claude settings or a router connection.

Keep your existing account in the default directory. On the environment's machine,
create the second login:

```bash
mkdir -p ~/.claude_personal
CLAUDE_CONFIG_DIR=~/.claude_personal claude auth login
```

Add another Claude instance in **Settings > Providers**:

| Instance        | Binary path | CLAUDE_CONFIG_DIR path |
| --------------- | ----------- | ---------------------- |
| Claude Work     | `claude`    | Leave empty            |
| Claude Personal | `claude`    | `~/.claude_personal`   |

An empty config-directory setting uses Claude Code's normal configuration. The
custom setting changes `CLAUDE_CONFIG_DIR`, leaving `HOME` and the system keychain
location intact. Use the same variable for the login command. Setting `HOME`
instead can put credentials where this provider will not find them.

Check the account reported in provider settings after signing in. Existing
threads can switch only between Claude instances with the same config directory.
Separate account directories stay isolated, including their local conversation
state. Claude does not have Codex's shared-home and shadow-home arrangement.

For presets that differ only in API keys or endpoints, use the instance's
**Environment variables**. Variable assignments do not belong in **Launch arguments**.

File paths in the `--settings` and `--append-system-prompt-file` launch arguments
can start with `~` for the home directory of the machine running iglo.code. Any
other relative path is read from the thread's project folder, or its worktree.

Claude Code's verbose mode can stay enabled when you use Claude for text generation, including
thread titles, branch names, commit messages, and pull request descriptions. On a remote connection,
iglo.code uses the Claude configuration on the connected server.

## Compact long conversations

Set **Auto-compact after** in the Claude provider settings to an integer between
`100000` and `1000000`. For example, `300000` asks Claude to summarize at about
300,000 tokens. This changes when compaction happens, not the model's context
window. Leave it empty for Claude Code's default.

**Background compaction** in **Settings → Labs** lets iglo.code prepare a summary
on a copy of the conversation. Each summary
[counts toward Claude usage](https://code.claude.com/docs/en/settings-reference#precomputecompactionenabled),
even if you never use it. Set `"precomputeCompactionEnabled": false` in Claude's
settings to skip background summaries while keeping automatic and manual
compaction. While a server the agent started is running, such as a dev server or a
database, Claude compacts the conversation in place, because switching to the copy
would stop that server.

You can also send `/compact` in an existing conversation. Claude Code also
compacts automatically. To see context usage, see
[commands and skills](./composer.md#commands-and-skills).

When you return to a large thread after Claude's prompt cache expires, a
**Compact** chip with the thread's token count shows
next to the send button. While it is on, Enter summarizes the history first, then
sends your message. Click the chip to switch it to **Keep** and keep the full
history for that message. The cache lasts about an hour on a Claude
subscription and 5 minutes with an API key, Bedrock, or Vertex. See [commands and skills](./composer.md#commands-and-skills) for using
composer commands.

**Compact idle threads** in **Settings > Providers > Advanced** controls this for threads
over 200,000 tokens. Each Claude provider's settings can override it:

- **When you return** shows the **Compact** chip described above.
- **Before the cache expires (beta)** tries to compact an idle thread shortly before its
  prompt cache expires, while the history is still cached. This is the default.
  The compaction appears in the thread as a `/compact` turn sent by iglo.code.
  A server restart picks the wait up again. If the window is missed, such as when
  you enable this mode after the cache has expired, it falls back to
  **When you return**. Switch the chip to **Keep** to keep the full history for that message.
- **Never** skips idle compaction and Claude's resume prompt. **Auto-compact after**
  still applies, and you can still compact by hand.

A scheduled task that continues the same thread sends `/compact` right after
its run when neither it nor another task continues the thread before the cache
expires. **Never** turns this off.

Other providers that report when their prompt cache expires follow the same setting.

**Compact long threads** in the same section compacts any idle thread, on any provider, once its
context reaches a share of the model's window (78% by default). It shows a **Context limit** note
and a `/compact` turn sent by iglo.code once the thread is idle. A provider that cannot compact gets
a **Context rotation** note instead: your next message continues in a fresh session that receives
a summary of the conversation, shown as **Recovered context**. An ACP agent that does not offer
`/compact` shows one failed `/compact` turn before it rotates. A compaction that fails for another
reason, such as a usage limit, is tried again after your next message. Providers that
do not report their context window, such as some ACP agents, are skipped. Choose **Never** to
turn it off.

## Usage limits

If your Claude subscription runs out of usage mid-turn, the thread shows which
limit was reached and the remaining wait when Claude provides a reset time.
Claude Code holds the turn until that window reopens, so it can keep showing as
working. Wait for the reset, or stop the turn and continue later. The warning's
timestamp shows when the displayed wait started.

## Auto mode

In **Auto**, Claude asks about the actions its review leaves open. Where Claude's settings (`disableAutoMode` in managed, user, or project settings) turn its Auto mode off, the permissions menu shows **Auto** as unavailable for that project, with whose settings do it. A Claude thread set to Auto anyway, or whose model has no Auto mode, asks like **Supervised** and says so once in the thread. See [Permission modes](./permission-modes.md#provider-differences).

## Steering

When you steer, iglo.code immediately asks Claude to move shell commands and
subagents to the background, so Claude can read your message while the work continues. Other tool
calls may need to finish first. The message shows as unread until Claude reads it. If Claude drops it before
reading it, the message is sent as the next turn, after any messages queued before it.
If Claude exits or the server restarts first, the message waits in the queue in that
same place until you resume it. If you press Stop, iglo.code shows a notice with the text
of any steer Claude had not read.

## Skills

Claude skills come from the config directory's `skills` folder and the project's
`.claude/skills` folder. If both define the same name, the config-directory copy
wins. Skills disabled in Claude's settings do not appear in the composer.

Use `# Claude

iglo.code uses Claude Code's login and configuration. Start with the default provider
for one account; [provider setup](./install.md#providers) covers installation and
shared provider settings.

## Set up Claude Code

Click **Set up** next to Claude Code on the Welcome page, or open Claude Code in
**Settings → Providers**. iglo.code installs Claude Code with Anthropic's installer
if it is missing, then starts Claude Code's own sign-in at claude.ai in your
browser; iglo.code never asks for your Claude password. Choose **Claude
subscription** or **Anthropic Console**. Signing in from another device shows a
code on claude.ai: paste it into iglo.code. You can still run `claude auth login`
yourself, or choose **Do it in a terminal instead**.

## Separate accounts or configurations

Use a separate Claude config directory for each account. This also works for named
presets that need different Claude settings or a router connection.

Keep your existing account in the default directory. On the environment's machine,
create the second login:

```bash
mkdir -p ~/.claude_personal
CLAUDE_CONFIG_DIR=~/.claude_personal claude auth login
```

Add another Claude instance in **Settings > Providers**:

| Instance        | Binary path | CLAUDE_CONFIG_DIR path |
| --------------- | ----------- | ---------------------- |
| Claude Work     | `claude`    | Leave empty            |
| Claude Personal | `claude`    | `~/.claude_personal`   |

An empty config-directory setting uses Claude Code's normal configuration. The
custom setting changes `CLAUDE_CONFIG_DIR`, leaving `HOME` and the system keychain
location intact. Use the same variable for the login command. Setting `HOME`
instead can put credentials where this provider will not find them.

Check the account reported in provider settings after signing in. Existing
threads can switch only between Claude instances with the same config directory.
Separate account directories stay isolated, including their local conversation
state. Claude does not have Codex's shared-home and shadow-home arrangement.

For presets that differ only in API keys or endpoints, use the instance's
**Environment variables**. Variable assignments do not belong in **Launch arguments**.

File paths in the `--settings` and `--append-system-prompt-file` launch arguments
can start with `~` for the home directory of the machine running iglo.code. Any
other relative path is read from the thread's project folder, or its worktree.

Claude Code's verbose mode can stay enabled when you use Claude for text generation, including
thread titles, branch names, commit messages, and pull request descriptions. On a remote connection,
iglo.code uses the Claude configuration on the connected server.

## Compact long conversations

Set **Auto-compact after** in the Claude provider settings to an integer between
`100000` and `1000000`. For example, `300000` asks Claude to summarize at about
300,000 tokens. This changes when compaction happens, not the model's context
window. Leave it empty for Claude Code's default.

You can also send `/compact` in an existing conversation. Claude Code also
compacts automatically. To see context usage, see
[commands and skills](./composer.md#commands-and-skills).

When you return to a large thread after Claude's prompt cache expires, a
**Compact** chip with the thread's token count shows
next to the send button. While it is on, Enter summarizes the history first, then
sends your message. Click the chip to switch it to **Keep** and keep the full
history for that message. The cache lasts about an hour on a Claude
subscription and 5 minutes with an API key, Bedrock, or Vertex. See [commands and skills](./composer.md#commands-and-skills) for using
composer commands.

**Compact idle threads** in **Settings > Providers > Advanced** controls this for threads
over 200,000 tokens. Each Claude provider's settings can override it:

in the composer to select a skill. Enabled installed Claude plugins,
and plugins synced from your claude.ai account, also contribute skills under
names such as `plugin:review`. Skills marked `disable-model-invocation` can
still be started by you. Invoke those one per message: Claude directly runs only
the last named skill and may try to start earlier ones through its Skill tool,
which refuses skills reserved for manual invocation.

## Task lists

To show Claude task lists in the web app, add
`CLAUDE_CODE_ENABLE_TODO_TOOLS=1` under **Variables** in the Claude instance's
**Environment** section in **Settings > Providers**. Each update shows as a Tasks
row in the thread; open it to see every step.

## Sign in to an MCP server

When an MCP server you added to Claude needs you to sign in, it shows under **Needs attention**
in **Settings → Tools**, and the Settings button in the sidebar shows a dot. Choose **Sign in**
next to the server and approve access on the page it opens. Your browser then goes to a page that
may not load, especially when Claude runs on another machine: copy that page's address, paste it
into iglo.code, and choose **Finish sign-in**. Claude keeps the sign-in and reconnects the server.
Connectors you added on claude.ai are signed in on claude.ai, so iglo.code doesn't ask about them.
Signing in needs permission to manage providers.

## Claude in Chrome

When the [Claude in Chrome extension](https://code.claude.com/docs/en/chrome) is installed in a
common Chrome, Edge, Brave, or other Chromium browser profile on the machine that runs Claude, new
Claude sessions start with Claude in Chrome on. Ask Claude to use your browser when a task needs
your signed-in sites. Claude still uses iglo.code's own browser for normal preview work.

- You need a direct Anthropic `/login` plan. The extension must be on and signed in to the same
  Claude account. Claude Code keeps Chrome off for API keys, `setup-token`, Bedrock/Vertex, WSL,
  and organizations that block it. The first connection can ask you to restart your browser.
- iglo.code looks for the extension only on the machine that runs Claude. Claude Code picks the
  browser it connects to.
- If iglo.code does not find your browser profile, add `--chrome` to **Launch arguments**.
- To turn it off, add `--no-chrome` to **Launch arguments**. You can also set
  `CLAUDE_CODE_ENABLE_CFC=0` in the instance's **Environment → Variables** or in your user or
  managed Claude settings, or turn off **Enabled by default** in Claude Code's `/chrome` menu.
- Turning off **Settings → Browser → Agent browser access** only stops iglo.code from turning it
  on automatically. Your explicit Claude in Chrome settings still apply. Project settings cannot
  turn it on.
- Claude acts on sites under your normal Claude permissions. Your permission mode and rules decide
  when it asks first.

## OpenRouter

Create a Claude instance with its own config directory, such as
`~/.claude_openrouter`, and keep **Binary path** set to `claude`. In that instance's
**Environment variables**, use:

| Variable               | Value                                     |
| ---------------------- | ----------------------------------------- |
| `ANTHROPIC_BASE_URL`   | `https://openrouter.ai/api`               |
| `ANTHROPIC_AUTH_TOKEN` | Your OpenRouter API key, marked Sensitive |
| `ANTHROPIC_API_KEY`    | An explicitly empty value                 |

If that Claude config directory has a cached Anthropic login, run `/logout` in a
Claude Code session using that directory before starting the router setup. Cached
login credentials can conflict with the router token.

Select the model you want in iglo.code. For an OpenRouter model outside the built-in
list, open that Claude instance in **Settings > Providers** and add its full model
ID with **Add custom model**. Then select it in the chat model picker.
`ANTHROPIC_DEFAULT_*_MODEL` variables map Claude Code aliases such as `sonnet`; they
do not replace the explicit model ID selected in iglo.code. Custom models may have
fewer effort, thinking, or context controls than built-in models.

Verify the model used in OpenRouter's activity dashboard. For current compatibility
requirements, use the
[OpenRouter Claude Code guide](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration).

## Other routers

A local router uses an ordinary Claude provider instance. Give it a separate
config directory and put the router's endpoint and credential variables in that
instance's **Environment variables**. The router must run where the environment
can reach it. Follow the [Claude Code Router instructions](https://github.com/musistudio/claude-code-router)
for its installation and routing configuration.

**CLIProxyAPI**: To keep Claude's prompt cache working through a [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) hub:

1. Add `iglo-code` to `upstream.claude.header-defaults.native-entrypoints` in the hub's config. Without it, the hub rewrites iglo.code's requests, and a thread can write most of its conversation to the cache again.
2. Then add `ENABLE_PROMPT_CACHING_1H=1` to the Claude instance's **Environment variables**. Without it, the cache lasts 5 minutes instead of 1 hour.
