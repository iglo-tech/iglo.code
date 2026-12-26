# Subagents and delegation

iglo.code supports running parallel agents—either spawned natively by a provider or delegated through iglo.code's orchestration tools—so a parent thread can split up research, implementation, or reviews across models, worktrees, or machines.

## Two kinds of subagents

| Type                             | How it starts                                                                                                                                                        | Interactive?                                | Where approvals go                                       |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------- |
| **iglo.code-delegated subagent** | Agent calls `delegate_task` (supports choosing another provider/model, an isolated git worktree, or a [linked machine](./remote-access.md#link-another-environment)) | Yes—has its own composer                    | In the child thread (and surfaced via parent)            |
| **Provider-native subagent**     | Spawned internally by Claude, Codex, Grok Build, GitHub Copilot, Antigravity, fx, or Pi                                                                              | Read-only—message the parent thread instead | Bubbles up to the parent thread with the subagent's name |

> Tip: Type `@` and part of a model name (such as `@opus` or `@opus:opencode`) in your prompt to tell the agent which model to delegate to without changing the current thread's model.

## Follow and manage subagents

- Expand the work duration and select a subagent to see its timeline. Use **Show more** to reveal the remaining agents in place and **Show less** to shorten the list.
- **Side panel vs. main view**: Subagents open as a tab in the right panel by default (`Cmd`/`Ctrl`-click or middle-click opens in the main view). Change the default in **Settings → Chat → Open subagents and side chats in**.
- **Stopping & archiving**: Pressing **Stop** on a parent thread also stops its delegated subagents. Wait for or cancel active delegated tasks before archiving the parent thread.
- **Deleting**: Open the subagent in the main view and choose **Delete** from its title menu.
- **Permissions**: A delegated subagent can never exceed its parent thread's [permission mode](./permission-modes.md).
- **PR watching**: Subagents cannot watch pull requests—the parent thread watches PRs instead.
- **Linked machines**: Delegating to a linked machine runs a regular thread on that host and wakes the parent when done; you can watch it live (read-only) without pairing directly ([Read a linked machine's threads](./remote-access.md#read-a-linked-machines-threads)).

## Watch independent lead threads

A coordinator can follow independent top-level threads in its project on the same
iglo.code server. Launch a lead without a prompt, call
`watch_thread({threadId, wakeOnDone, manageContext: true})` from the coordinator,
then send the assignment. You can also watch a lead already working. Each lead
can have one coordinator. Their permission and interaction modes must allow
messages in both directions.

The lead calls `thread_signal({event, summary})` with a summary of up to 500
characters. Use `blocked` when it needs intervention, `decision` when the
coordinator owns the decision, `done` when the assignment is complete, and
`resolved` to clear an obsolete blocker silently. Give a lead `wakeOnDone: true`
when its completion unblocks other work or frees capacity the coordinator needs.

iglo.code groups actionable updates over 15 seconds and delivers them when the
coordinator next becomes idle. Routine turns and PR updates stay quiet, as do
quota failures with a scheduled retry. A terminal failed or interrupted lead run
can wake the coordinator. `watched_threads({})` returns the latest status of each
lead, including silent completion. A failed run preserves any open question.
Call `unwatch_thread({threadId})` on completion before reusing a lead.

Stop on the coordinator cancels the queued batch and keeps the roster. New
signals stay recorded until work resumes. Stop on a lead records who stopped
it without waking the coordinator. A user Stop requires user permission to
resume. A new assignment restores delivery unless the queue holds it.
Resume, resuming the queue or sending a held message restores delivery too.
Notifications, scheduled tasks and compaction keep the hold.
If a signal returns `recorded: false`, save it and replay it once the watch is
restored. A settled or archived coordinator receives no wakes.

With `manageContext: true`, iglo.code checks completed idle turns at 150,000
tokens for the coordinator and 250,000 for a lead still working. A smaller
provider or configured context limit takes precedence. The server uses the
existing compaction or session rotation settings, skips an expired reported
cache, and keeps the normal quota retry behavior.
