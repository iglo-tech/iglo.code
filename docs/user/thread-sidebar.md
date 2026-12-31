# Working with threads

## Start a thread

**New thread**, the pencil beside the sidebar search, starts in the project selected in the project rail. Under **All projects** it asks which one. It keeps your model and mode unless the project or environment has a default model.

Threads in one checkout share files and a branch. Choose **New worktree** for isolation, or **New thread in this worktree** in the branch toolbar to share one. Shift-click several models in a new Git thread to give each the same prompt in its own worktree.

Press `Cmd/Ctrl+Enter` to send and open another draft or, from an idle thread, advance to the next thread. Add Shift if that's already your send shortcut.

### Start without a project

Pick **No project** (`mod+alt+n`). Each thread gets its own dated folder under `~/.iglo.code/scratch`. **Turn into project** keeps the folder in place. Use [Git actions](./source-control.md#show-git-actions) → **Initialize Git** for version control. Deleting the thread leaves its folder. Scratch threads aren't available inside a Git-managed iglo.code data directory.

## Move or repair a thread

### Move a thread between projects

Choose **Move to project** in an idle thread's menu (under **Organize** in the sidebar) and pick the destination. The conversation, link and scheduled tasks follow. Files stay behind, and the saved branch and pull request links are cleared. The undo notice restores everything for a few seconds. [Moving between machines](./remote-access.md#continue-a-thread-on-another-machine) can transfer files too.

### Missing folders

Restore the folder and choose **Check again**, **Choose folder** for a worktree, or **Continue without project** for an empty folder. **Change project folder** affects every thread using that project folder.

## Find and organize work

### Switch projects

The left rail lists pinned projects first, then the rest by latest activity. Click an icon to show that project, Shift-click to combine several, or choose **All projects**. The bell below it lists every thread that needs you, from any project. A mark means unread finished work, a red count means input needed or failures, and a blue dot means running work.

Projects quiet for a week leave the rail until something happens in them. Pinned projects stay. The button at the end lists settled ones. Right-click an icon to pin or settle it, and change the wait in **Settings → General → Auto-settle inactive projects**.

### Search, pin and reorder

- Search by title, branch, PR, project or message with `Cmd/Ctrl+K`. Quote an exact phrase. Drag the sidebar's right edge to resize it.
- **Copy reference** prefers the PR. Use **Copy link** for the conversation or **Copy other → Thread ID** for scripts.
- Pin or drag threads to reorder them, or drag one to another section to change its state. Drop files on a thread row to attach them there.
- **Settings → General → Working section** moves busy threads, and those waiting on subagents, watched PRs or background work, below the active list until they finish or need you.
- **Settings → Labs → Boring sidebar (group by project)** puts active threads in a folder per project. Set **Settings → General → Project order** to **Manual** to drag folders.

### See scheduled tasks

The **Scheduled** section lists upcoming tasks for the shown projects, soonest first, with **Listening** for webhooks and **Paused** for tasks you turned off. A red clock means the last run failed. Click a task to run, edit or pause it. Create tasks in [**Settings → Scheduled tasks**](./project-settings.md#scheduled-tasks).

### Thread groups (beta)

Groups are on by default. Change **Settings → Labs → Thread groups** on each machine. From the thread menu choose **Add to group**, **Move to group** or **Remove from group**, or drag threads together. Use the group menu to start a thread, edit or ungroup. A collapsed group shows its most urgent status. Reopen a settled member to find a fully settled group. Joining an entirely snoozed group can snooze the new member too.

## Settle, snooze, and archive

Use the thread menu. `mod+z` or **Undo** reverses a change while the notice is visible.

- **Snooze** until a preset time, **Custom…** or **Indefinitely**. Work continues. Input requests, errors and messages can wake it early. Expand **Snoozed** in the sidebar and choose **Wake thread**. Edit presets in **Settings → Threads → Snooze options**.
- **Settle** keeps the thread searchable. Reopen from **Settled** or send a message. Idle terminals close and [settle actions](./iglo-code-json.md) can run. Uncommitted work is saved before [worktree cleanup](./project-settings.md#storage-cleanup), but ignored files are not.
- **Archive** removes it from search and blocks messages, including scheduled tasks. Restore in **Settings → Archive**.

Drag from **Settle**, **Un-settle** or **Wake** across several rows. Press `Esc` to cancel.

![Dragging down from one thread's Settle button selects the threads below it; releasing settles all of them and the Settled count goes up](./images/drag-to-settle.webp)

### Settle finished work

By default, seven idle days or a merged or closed PR can settle a thread. A PR counts only if you opened it there, checked it out there or linked it yourself. Other open linked PRs, active work and pending input prevent it. An agent woken by its merge can keep the thread open. Change the rules in **Settings → Threads** or choose the thread title → **Auto-settle behavior → Never**.

A dev server or other command an agent left running stops after an hour without chat activity, unless the agent is waiting on it or the thread is pinned or never auto-settles. **Turn it back on** in the chat runs it again. Change this with **Settings → Threads → Stop idle background processes**.

## Link a pull request

Open PRs matching the branch link automatically. Right-click a PR link to link or unlink it. See [PR watching](./source-control.md#linked-pull-requests-and-watching).

## Resume after a usage limit

Choose **Resume** in an empty composer after reset. If the provider gives a reset time, choose **Resume at reset** or **Snooze until reset**. **Resume after usage limits** in **Settings → Threads** schedules this for every limit stop and is on by default. Choose **Cancel auto-resume** to stop retries.

- **Delegated work** can wait up to five minutes for a known quota reset. For longer waits, the parent receives the limit and reset time. Settling or archiving the parent prevents automatic retries of its local subagents. A **Resume at reset** choice on the child still applies. Cancel a task you’ve replaced so it stays stopped.
- **Workflow steps** follow the workflow’s retry policy. You can still choose **Resume at reset** on a specific step.

**Hide quota-exhausted models** in **Settings → Threads** keeps agents from starting work on a model whose reset is further away than **Reset grace window** (60 minutes by default). Scheduled tasks can still use any model.

## Inspect agent work

Use **Agents**, **Lineage**, or the **Subagents** tab to follow [delegated work](./subagents.md). With proactive panels on, that tab opens when a subagent starts. Thread details list the local servers its terminals started, with their ports. Stopping one needs terminal access.

## Side chats

Send `/side <question>` or `/btw <question>`, or select text in a reply or HTML preview and choose **Ask in side chat**. The side chat shares the parent's folder, permissions and starting context. Find it under **Side chats** in thread details. Choose **Add to chat** to bring back results. Deleting or archiving the parent also affects its side chats.

![The right panel, highlighted, open beside a thread. Its + button opens a new tab: Browser, Terminal, Files, Diff, Pull request, Linked items, Device, or Side chat](./images/right-panel.webp)

Side chats and [subagents](./subagents.md) open beside the thread. Cmd/Ctrl-click to open in the main view. Change the default in **Settings → Chat**.
