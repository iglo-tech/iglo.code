# Antigravity

iglo.code runs Google's official Antigravity CLI (`agy`) on your selected environment,
through its ACP agent. The default provider uses the same Google sign-in as `agy` in your
terminal on that machine. Google controls model availability and account access.

## Set up Antigravity

Click **Set up** next to Antigravity on the Welcome page. It turns Antigravity
on, installs `agy` with Google's installer if it is missing, then starts Google sign-in.

To set it up from settings instead, open **Settings > Providers**, choose the environment that runs
your project, and enable Antigravity. Install it there, then choose
**Sign in** and complete the browser sign-in. Wait for iglo.code to confirm
account access and load models before starting a thread.

Installation continues if you leave settings or reconnect. Setup requires
permission to operate the environment; update an older server if it does not offer
Antigravity setup.

If you already ran `agy login` in a terminal on that environment, **Sign in** uses
that account without asking Google again. Run `agy login --status` with Antigravity 1.5.28
or newer to check the sign-in. Update older versions for full keyring and account support.

### Sign in from a remote device

Google finishes on an Antigravity page that shows a code. Paste that code, or the
page's full address, into the code field in the client where you started sign-in.
This works the same from any device.

The code is temporary. Paste it only into the setup field. The page alone does not
confirm account access; wait for iglo.code's confirmation.

### Other sign-in methods

Choose **Sign-in method** in the Antigravity provider settings:

| Method                     | Credentials                                                                                  |
| -------------------------- | -------------------------------------------------------------------------------------------- |
| Google account             | Personal Google sign-in in the browser                                                       |
| Gemini Enterprise          | Browser sign-in, GCP project, and GCP location                                               |
| Gemini API key             | API key; choose Connect without a browser                                                    |
| Agent Platform / Vertex AI | API key, or GCP project and location with Application Default Credentials on the environment |

The environment stores the Antigravity API key outside its settings file, and
clients only see whether one is saved. The agent uses the method and credentials selected for this instance;
ambient `GEMINI_API_KEY` and Google credential variables do not override them.
Changing the method stops the instance's sessions. Sign out before replacing an
account.

## Install and update agy

**Install Antigravity** runs Google's installer on the environment:

```sh
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

It puts `agy` in `~/.local/bin`, and iglo.code links to the `agy` it finds on the
environment's `PATH` (or in `~/.local/bin`). You can also run the installer
yourself, then choose **Refresh provider status**. Provider settings show the
path and version iglo.code links to. If the installer fails, its output is shown
under the button.

To use an `agy` somewhere else, set **Binary path** to it and update it yourself.

When Google releases a newer `agy`, it updates with your other providers from the
sidebar **Update** button (see [Updating](updating.md)), which runs `agy update`.
iglo.code needs Antigravity 1.5.1 or newer and recommends 1.5.12 or newer;
sessions do not start on an older one. You may need to sign in again after
updating from a version older than 1.5.1. Threads already running finish with
their original version; new sessions use the updated one.

Earlier iglo.code releases downloaded their own copy of Antigravity. If `agy` is
not installed, iglo.code still runs that copy, but it no longer updates, and
provider settings ask you to install `agy`. Once `agy` is installed, iglo.code
uses it. The old copy stays in iglo.code's `tools` folder until you delete it.

## Models and threads

The model list comes from your Antigravity account, including Claude and GPT models
when your plan has them. Pick a thinking level beside the model list in the model picker; it
shows only the levels the selected model supports. A resumed thread keeps its
selected model. If access to that model ends, select another available model
before continuing.

Antigravity creates empty `.gemini/skills` and `.agents/skills` folders in the
workspace when a session starts. Git does not track empty folders, so they never
appear in commits.

The default Google account also uses your terminal's Antigravity hooks and saved permission
rules. Check the rules in `~/.gemini/antigravity-cli/settings.json`. An allowed action can run
without asking you again, even in Supervised mode.

Use Antigravity's native `/plan` command for planning. Tool approvals follow [Permission modes](./permission-modes.md).
Questions with fixed choices still need one of the offered answers, even in
**Full access**.

On web, [Edit from here](./composer.md#edit-an-earlier-prompt) works with
Antigravity. Antigravity cannot rewind its own conversation, so the next turn
starts a fresh Antigravity session and iglo.code sends it the kept conversation,
without the turns you removed.

Use `/compact` to summarize a long conversation when your Antigravity version
offers that command. If it is unavailable, update `agy` or send `/clear` when you
need a fresh context.

### Skills and attachments

Put project skills in `.agents/skills`. iglo.code also reads `.gemini/skills` and the
legacy `.agent/skills` directory. Among these project locations, the first copy
wins in this order: `.gemini/skills`, `.agents/skills`, `.agent/skills`. See
[commands and skills](./composer.md#commands-and-skills) for invoking them.

Skills for every project go in `~/.gemini/config/skills` or
`~/.gemini/antigravity-cli/skills`. Antigravity does not read `~/.agents/skills`
on its own; to share a folder like that one, list it in `~/.gemini/config/skills.json`
(or a project's `.agents/skills.json`), and iglo.code shows the skills it declares,
honoring `inherits`, `include_only`, and `exclude`.

`~/.gemini/AGENTS.md`, `~/.gemini/GEMINI.md`, and the rule files in `~/.gemini/config/rules`
apply to every Antigravity thread.

Servers listed in `~/.gemini/config/mcp_config.json` are available in Antigravity
threads. A new session gives its profile MCP servers up to 10 seconds to finish
starting before its first turn. If you have global hooks, plugins, MCP servers or automatic
tool approvals, iglo.code uses another ready provider for titles and commit messages.

Antigravity receives images directly, and reads PDFs and text files as documents.
Audio goes directly when your Antigravity version accepts audio input and the file
is AAC, FLAC, MP3, M4A or MP4 audio, OGG, WAV, or WebM, up to 20 MiB each; images,
audio, and documents in one message share a 50 MiB limit. Other audio is passed as
a saved file path. Other attachments, including videos, are passed as a saved file path for
the agent to inspect with its tools.

### Subagents

Antigravity groups subagent activity into batches. Open a batch and select
**Subagent work** to read each child's role, prompt, and recent steps. This view
is read only: you cannot message or control individual subagents, and an idle
batch does not confirm that every child succeeded. If Antigravity did not record
which children a batch started, the view says so. See
[agent work](./thread-sidebar.md#inspect-agent-work) for where to inspect
activity.

## Accounts and removal

Signing out of the default Google account here also signs you out in the terminal and vice versa.
On Linux, add another Antigravity instance in **Settings > Providers** to use a separate
Google account. On macOS, `agy` shares a Keychain login across profiles.

If you used an earlier iglo.code release and only signed in through the app, sign in once
more on the device. When you continue an older thread, iglo.code copies its conversation to
`~/.gemini` and keeps the original. Your threads can also appear in `agy`'s conversation list.

| Action   | Effect                                                            |
| -------- | ----------------------------------------------------------------- |
| Disable  | Stops the instance's sessions and keeps its Google sign-in.       |
| Sign out | Stops the instance's sessions and removes its saved Google login. |

Both keep thread history and workspace files. Sending `/logout` by itself in
a thread signs out its instance, including stopping that instance's other sessions.
That needs a client allowed to manage providers, and it has to be your own message:
`/logout` from an agent or a scheduled task is refused.
Sign out, then sign in again to replace an account.

## Run a native goal

When your Antigravity runtime offers `/goal`, send `/goal` followed by a verifiable
objective. Antigravity keeps working until it completes the goal or you cancel it.

Use Stop to interrupt a running goal, then ask Antigravity to stop pursuing it
before starting more work. Ordinary follow-ups wait until the running turn ends.
iglo.code does not support Antigravity goal status, pause, resume, or clear commands.

## Check access and troubleshoot

Open **Usage > Limits** to see the remaining Gemini and shared Claude/GPT allowances
for Google sign-ins. Each group has separate five-hour and weekly limits and reset
times. Limits refresh with provider status and include usage outside iglo.code.
They need Antigravity 1.5.22 or newer, which iglo.code reads with `agy usage`.
When Antigravity reports the account email, machines signed in to the same account show
the same limits.

A server restart keeps your Google sign-in. The provider shows the saved account
until a session, a refresh, or a sign-out reports something new.

To check access and reload models, use **Refresh provider status**
in provider settings. If asked to sign in again, use provider settings.

If Google reports `SUBSCRIPTION_REQUIRED`, an account restriction, or a usage limit,
follow the provider's message and any retry time. See [Google's account plans][plans]
for eligibility.

[plans]: https://antigravity.google/docs/plans
