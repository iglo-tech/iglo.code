# Welcome page

iglo.code shows a Welcome page when you open a new installation. Existing
workspaces skip it. It shows what iglo.code found on the computer you are using,
on one page: your agents and projects from your Claude Code, Codex, and Pi history. Only an agent is needed to start chatting.

To see the page again, go to **Settings → About → Welcome page** and select
**Open**. Direct links, such as Settings, open normally before setup is done.

To import more projects later, open **Settings → Projects → Import projects and
their threads**. It scans the environment shown there; pick another environment in
Settings to import from it.

To add more computers, use **Settings → Environments**.

If iglo.code cannot confirm the workspace during startup, it shows
**Still connecting** instead of opening the app. Select **Reload** to try again.

If iglo.code cannot read your saved settings, it shows **Could not read settings**.
Select **Retry** after storage becomes available. Setup does not replace
unreadable settings with defaults.

## Agents

Claude Code, Codex, and Antigravity are always listed first. Other agents on the
computer follow, then **Add more agents** for everything else.

**Set up** opens one agent and walks you through numbered steps, one agent at a time:

1. **Install** runs the vendor's own installer on the computer, which puts the CLI
   where it normally goes. **Show command** shows what runs. Skipped when the agent is installed.
2. **Sign in**: press **Open** to open the vendor's sign-in page in a new tab.
3. **Paste the code**: when the page shows a code, paste it and press **Finish**.
   On the same computer the page finishes the sign-in by itself.

Codex on another device shows a code instead: copy it, then enter it on the page
**Open** shows. **Other ways to sign in** lists other methods, such as an API key
or a terminal. **Cancel** stops the agent's install or sign-in.

- **Set up all** installs every agent that is not ready, then opens them one by one.
- When the computer cannot install or sign in for you, the step opens a terminal
  with the command typed in.
- **Update**, or selecting another agent, opens its page in **Settings → Providers**.
  **Browse** opens the ACP Registry.
- When a chat's agent is not installed or not signed in, its banner offers **Set up**,
  which opens this page with that agent's setup started.

Projects and the phone open once one agent is ready. Select **Start** then, or
**Start without an agent** to enter the app at once.

## Projects

iglo.code finds directories that Claude Code, Codex or Pi has used. Git repositories
are listed first, newest activity on top. When the remote is on GitHub, the
group shows the repository as `owner/name`. Clones with the same remote share
one group. Directories that are not git repositories sit under "Other folders".

The page offers git repositories active within the last 30 days with at least
three conversations, already checked. Projects already in iglo.code are not checked
again. Uncheck the box to start without them, or
select **Review all** to pick from everything found, with "Select all" and
"Select none". Linked worktrees of bare repositories
can be offered as separate projects. Conversations in other linked git worktrees
count toward their main checkout, so a repository is offered even if you only
worked in its worktrees. Your home directory, the system temporary
directory, and `Downloads` are never offered on their own. Add one as a project first, for example
`iglo.code project add ~`, and it is offered with its conversations. Codex chats kept in its scratch
folder count toward their Codex project.

A large or malformed history can reach the scan limit. iglo.code keeps the
projects it found and warns when projects or conversations may be missing.

Imported projects include Claude, Codex and Pi conversations active within the last
30 days. You can continue those conversations in iglo.code. Pi is off by default:
open **Add more agents** and select **Turn on** next to Pi, and the page looks for
its sessions too. Pi sessions
are read from each enabled Pi provider's session directory, which follows
`PI_CODING_AGENT_SESSION_DIR` and `PI_CODING_AGENT_DIR` in its environment. A
Pi conversation imports its active branch, the one Pi reopens.

Conversation import is best effort. iglo.code keeps the first user prompt and the
newest remaining visible user and assistant messages, with 200 messages total.
It omits tool activity and attachments. For Codex, it omits generated setup
context only when a canonical user event and a valid shared turn ID identify the
same user turn. Ambiguous legacy or response-only context stays in the imported
conversation so iglo.code does not remove user text. For Claude, slash commands
and `!` shell commands appear as you typed them; their output, background task
notifications and interruption markers are left out, and a conversation that
only ran commands such as `/clear`, with no reply, is skipped. It reads one
conversation at a time and skips files larger than 4 GiB. It also skips a conversation when the
message text and metadata it keeps need more than 32 MiB of memory. Tool output
does not count toward that limit. It skips a conversation with more than 100,000
records every time, so opening the page again does not import it. It ignores
malformed records and conversations with no messages, such as a session opened
in an editor but never used. It skips unreadable or unparseable conversations.

Each import attempt reads up to 100 conversations and 4 GiB per project.
Conversations with no messages count toward the 4 GiB but not the 100. To
continue a large batch, open the Welcome page again and pick the project in
**Review all**. Completed conversations are not imported again. You can continue
without the remaining history.

You can start without importing. While an import runs, iglo.code stays on the
Welcome page. If you quit, open the Welcome page again from **Settings → About**; the
projects you started stay checked.
