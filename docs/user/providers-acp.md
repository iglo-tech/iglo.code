# ACP providers

iglo.code can run installed ACP commands or coding agents from the official
[ACP Registry](https://agentclientprotocol.com/get-started/registry). Registry agents bring their
own models, tools, and sign-in, while iglo.code provides projects, threads, checkpoints, and task
delegation.

Agents that iglo.code supports as their own providers, such as Codex, Claude, Grok Build, OpenCode,
Pi, GitHub Copilot, and [Antigravity](./providers-antigravity.md), don't appear in the Registry list. Enable them in
**Settings → Providers** instead.

iglo.code prefers the current ACP v2 preview protocol and uses its richer messages, usage, plans,
configuration, compaction, and agent-terminal updates when the agent supports them. It also
negotiates ACP v1 for Registry agents that have not migrated yet, so they continue to work through
the same generic integration.

Claude Agent uses the ACP v2 preview by default for Registry and local `claude-agent-acp`
commands. If you encounter preview issues, set `CLAUDE_AGENT_ACP_EXPERIMENTAL_V2=0` in the
provider instance's environment overrides to use ACP v1.

## Add an agent

1. Open **Settings → Providers**.
2. Select **Add provider** and search under **More agents** for the agent.
3. Select **Choose** on its result, then **Add provider**.
4. Sign in on the agent's settings page, which opens next.

Search only shows agents that can run on the connected server. Registry agents are third-party
code; review an agent's source and license before adding it.

## Add a local command

Choose **Settings → Providers → Add provider → Set up manually → Run a local command**. Enter the executable
name or path on the selected environment, add one literal argument per row, and choose a display
name. For DeepSeek Harness, use `dsh` with arguments `--profile` and `acp`.

Local commands require no registry entry or download. Environment overrides apply to the command;
credentials and skills remain managed by the installed agent or its wrapper. Models and reasoning
options come from ACP, including model IDs that contain JSON. iglo.code launches the executable directly
without expanding shell expressions.

## Where agents run

Registry agents always run on the machine that hosts your iglo.code server, even when you connect
from another device.

Agents install under `tools/<agent-id>/<version>/` inside the iglo.code home. iglo.code verifies SHA-256 when the Registry entry
provides one; entries without a checksum retain the Registry's HTTPS distribution guarantee.
Registry `npx` and `uvx` packages use iglo.code-owned npm prefixes and Python tool directories at the exact
version published by the Registry. Their commands are available in a new server terminal for
sign-in and direct use. Removing an agent's last provider instance removes iglo.code-managed binary files
but keeps package installs. To use an existing local binary, set **Executable override** explicitly.

iglo.code checks the Registry for new versions in the background and installs them for iglo.code-managed
agents on the next provider check; a check is skipped while that agent is starting a session.
Refreshing providers in Settings checks the Registry right away.

## Signing in

Open the agent's account section in **Settings → Providers**. Choose
**Sign in** and, if the agent offers several methods, select one.

Browser sign-in shows the agent's URL and waits for you to open or copy it before telling the
agent to proceed. The page opens on your device, while the agent runs on the environment.
Terminal methods run in an in-app terminal on that environment. iglo.code reconnects after terminal login and waits for the
agent to confirm sign-in before reporting success. You can cancel or retry an expired attempt.

Browser and terminal sign-in leave credentials in the agent's own store. Agents that use API keys
through environment variables still take those keys in the instance's environment settings.
A configured environment or agent home applies to both sign-in and chat.

If the agent advertises logout, choose **Sign out**. Changing a shared agent login stops running
threads for instances of that same agent on the environment. Thread history and workspace files
are kept. ACP does not describe account isolation, so adding another instance does not guarantee
a separate account; use the agent's own configuration to isolate accounts when supported.

If an agent cannot complete its advertised flow remotely, its CLI remains available on the
server. For example, Codex supports `codex login --device-auth`, and Grok Build supports
`grok login --device-auth`.

## Models and options

The model picker lists the models the agent reports. If the agent reports none, or hides some, add
your own model IDs under **Custom models** in the instance settings.

Other settings the agent offers, such as reasoning effort or approval mode, appear in the
composer's model picker, beside the model list, like they do for built-in providers. Models and options that change while an agent
is running update the picker without waiting for another provider probe.

## Commands and skills

Slash commands the agent provides appear under **Provider** in the `/` menu while a session is
running. Commands the agent names with a `$` prefix appear in iglo.code's `$` skill menu instead.

## Native sessions

When an agent advertises ACP session listing and import support, select it in **Settings → Providers**,
choose a project, and select **List sessions**. Importing one creates a deterministic iglo.code thread
backed by that native session. Importing the same agent session again returns the existing thread,
including when another client performs the import.

The thread keeps the native session's title and last-update value as provider metadata without
overwriting a title you set in iglo.code. Agents that report ACP context usage drive the thread details
context window and cumulative cost metadata. See
[commands and skills](./composer.md#commands-and-skills) to show it.
Text resources and links render as assistant output;
binary resources, images, and audio that iglo.code cannot render yet appear as explicit placeholders
instead of disappearing.

## Permissions and terminals

Registry agents read files, edit, and run commands themselves, under their own sandbox and
approval rules. They start in their own default mode, and their mode picker in the model options
menu switches it. How far an agent is confined depends on that mode and the agent's own settings,
so use its sandbox and permission controls when that matters.

When a registry agent asks for approval, iglo.code answers by the thread's
[permission mode](./permission-modes.md): **Supervised** shows the request in the conversation,
**Auto-accept edits** approves edits inside the thread's folders and shows the rest, and **Auto** and **Full access** approve
automatically. File reads and searches never wait for approval.

Devin runs its commands through iglo.code's terminals, and those commands follow the thread's
permission mode. For other agents, iglo.code shows the command, output, and exit status the agent
reports but does not run or stop their terminals.

Registry agents can schedule work and use iglo.code's MCP tools. Child-task presentation depends on what
the agent exposes: ACP has no portable native subagent-lineage contract, so richer delegation views
remain agent-specific.

## Token usage

iglo.code records per-turn token usage from any ACP agent that returns standard `PromptResponse.usage` counters (leaving turns as unavailable when an agent omits `usage`). Older agents that report cumulative session totals instead of per-turn counters can inflate recorded turn totals until fixed upstream.

## Checkpoints

Checkpoint rollback restores your files as usual. ACP agents cannot rewind their own conversation,
so the next turn after a rollback starts a fresh agent session and iglo.code sends it the kept
conversation, without the turns you rolled back.

Select an ACP model in **Settings → Threads → Text generation model** to use it for generated text,
such as thread titles, commit messages, and pull request descriptions. Branch names use this model
unless a source-control writer model is configured. Each request opens a separate session outside
the project checkout. iglo.code requests session deletion when the agent supports it. The agent controls
whether it retains session history.

## Advanced configuration

- **Executable override** runs an existing local executable instead of the managed distribution,
  keeping the registry-declared arguments and environment.
- **Authentication method** picks a specific method when the agent advertises more than one.
- **Custom models** adds model IDs the agent does not report.
