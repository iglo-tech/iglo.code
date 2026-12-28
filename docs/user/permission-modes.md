# Permission modes

Permission modes control when an agent needs your approval to act. Choose a mode in the message
composer; it applies to that thread. A new thread names its mode under the composer. In a thread
on your default mode, open the model picker and choose **Permissions** at its bottom, or press
`mod+shift+a`. A thread on another mode shows the mode next to the model.

Set the default for new threads in **Settings → Threads → New threads → Permissions**.
Projects can override the environment default. New threads use this setting rather than the
mode of the thread you were viewing. The initial default is **Full access**; existing threads
and modes you choose in a draft keep their permissions.

| Mode                  | Behavior                                                                              |
| --------------------- | ------------------------------------------------------------------------------------- |
| **Supervised**        | Requests approval for commands and file changes.                                      |
| **Auto-accept edits** | Approves file edits automatically; other actions can still require approval.          |
| **Auto**              | Uses the provider's automatic review to approve routine actions and ask about others. |
| **Full access**       | Allows commands and edits without approval prompts.                                   |

An administrator can cap the modes available on a machine with a
[managed policy](./managed-policy.md#permission-modes); modes above the cap show who manages them.

When an agent below **Full access** opens a pull request with iglo.code's own pull request tool and
the push would run one of the repository's Git hooks (`pre-push` or `reference-transaction`, as a
project with husky has), iglo.code asks you first. The request names the branch and the hooks: the
hook files, and any hook set up in Git's configuration (`hook.<name>.command`, which Git 2.54 and
later run). **Approve** pushes and runs them; **Decline** pushes nothing. You are asked each
time: there is no "always allow" for this request, and Plan mode asks too. An approval covers the
contents of the files and the commands it names: if one of them changes, you are asked again. A
change made in the moment between iglo.code's last look and Git starting the hook is not caught.
With husky 9 and Vite+ that is the hook's script, such as `.husky/pre-push`, along with the two
files they generate to start it. It does not cover what those go on to run or read, such as a
package script or another file a hook sources (`.husky/_/husky.sh` with husky 8), so a change
there is not asked about. A push that would run no hook is not asked about. An agent
whose provider cannot show the request pushes without running the hooks and is told so.
With Claude and Codex the push waits for your answer in iglo.code itself; with any other client
that asks you by itself, iglo.code goes by the answer that client sends.

## Remembering iglo.code tool approvals

When Codex asks to run a built-in iglo.code tool, such as starting a delegate, choose **Always allow in this project** to remember your approval for that tool and Codex instance. New threads in the same project use the saved approval.

Open **Settings → Tools → iglo.code tools** to revoke an approval. On mobile, open **Settings → Threads → iglo.code tools**. **Reset all** clears the approvals shown by your current filters.

## Git push hooks below Full access

This request is for that tool only. An agent that runs `git push` or a command such as
`gh pr create` itself, in its own shell, goes through its provider's approval for commands as the
table above describes, and the repository's hooks run with that command.

Approve or reject requests in the conversation to let the agent continue. Permission modes do
not prevent the agent from asking questions about the task. Subagent approval requests appear in
the parent conversation with the subagent's name, so you can respond without switching threads.

## Provider differences

Providers enforce permissions differently. Some read-only actions can proceed in **Supervised**.
**Auto** uses automatic review on Codex, Claude, Grok Build, Antigravity, Muse Code, fx, and GitHub Copilot; providers without
an equivalent, including OpenCode, fall back to asking. On Antigravity, actions their review
does not approve come to you for approval. On fx, prompts it still sends also come to you.

Antigravity offers **Auto** only when your Antigravity sign-in provides its Auto mode; some accounts,
including some personal Google accounts, do not. Without it, an Antigravity thread already set to
**Auto** runs in **Supervised**.

In **Auto**, Claude asks about the actions its review leaves open. Where Claude's settings (`disableAutoMode` in managed, user, or project settings) turn its Auto mode off, the permissions menu shows **Auto** as unavailable for that project, with whose settings do it. A Claude thread set to Auto anyway, or whose model has no Auto mode, asks like **Supervised** and says so once in the thread.

If Claude's review or a command rule blocks an action without asking, the thread shows what was
blocked and why. When Claude stops there instead of finding another way, the thread is marked
**Needs you** and does not settle automatically until you open it. A delegated thread still
settles, and its parent gets the reason. An action refused by your own hook or a file path rule
shows only as a failed tool call.

iglo.code offers no **Auto-accept edits** for Muse Code. A Muse thread set to it runs in
**Supervised**.

iglo.code offers no **Auto-accept edits** for fx, and **Full access** only with fx 0.0.14 or later. An fx
thread set to a mode its fx lacks runs in **Supervised**.

In every mode, GitHub Copilot reads workspace files and runs commands it considers read-only without asking.
See [GitHub Copilot](./providers-copilot.md#permission-modes).

Grok Build restricted modes enable the SDK sandbox where supported. See the
[Windows permission limits](./providers-grok.md#capabilities-and-limits).

ACP Registry agents run their own tools in their own mode; iglo.code answers their approval requests
by the permission mode. See [ACP Registry permissions](./providers-acp.md#permissions-and-terminals).

In **Full access**, commands that Codex's dangerous-command check would ask about run without
asking. Codex still asks before network access its managed network settings don't allow, unless
you already allowed commands for the session.

Codex offers only the modes your organization's `requirements.toml` or device management allows.
If it rules out `danger-full-access`, **Full access** is unavailable and a thread already set to it
runs in **Supervised**; if it also rules out `read-only`, pick a mode Codex offers. This covers
sandbox requirements only, not approval-policy requirements, and when Codex can't report its
requirements every mode stays offered.

Claude can still ask in **Full access** when its settings disable bypass permissions or require
approval for an action. Dangerous-removal safety checks in bypass mode reject the command with
the original warning. Claude can use a safe rewrite when the warning supplies one; otherwise it
continues without the removal and tells you what it skipped.
**Full access** also blocks PowerShell commands Claude can't check because they contain
`using module`, `using assembly`, `#requires`, or `Import-DscResource`, which can load code.
While a Claude approval is pending, type a text reply to decline that request and give feedback
directly to the agent that asked, including a subagent. Other pending requests stay unanswered.

Antigravity can still send native approval requests in **Full access**. It only offers remembered
approvals for actions that support them.

Kiro offers only **Supervised** and **Full access**. In **Supervised** Kiro also asks you to
review a turn's file changes. See [Kiro permissions](./providers-kiro.md#permission-modes).

See the [provider guides](./install.md#providers) for setup and provider-specific limits.
