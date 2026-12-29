# Working with threads

Use a new thread for a separate task. Choose **New worktree** when its code changes
need a separate branch and working directory. Threads in the same checkout share its
branch, so iglo.code refuses a branch switch there while one of them is working.

## Resize or hide the sidebar

Drag the sidebar's right edge to resize it. Continue left past its minimum
width to preview hiding it, then release to keep it hidden. Dragging back right before releasing
shows it again and continues resizing.

Move the mouse to the middle of the left window edge to find a handle. Drag it right or click
it to show the sidebar again. Dragging back to the edge before releasing hides the preview
and leaves it hidden. The sidebar toggle and shortcut still keep it open.

## Start a thread

**New thread**, the pencil next to the sidebar search, starts in the project you picked in the
project rail. Under **All projects** it always asks which project to use. **Shift-click** to start in
the current project, or use a project's own new-thread action. A new thread carries
your model and mode selections, unless the destination project or its environment has a default model.
Its branch and workspace mode come from your configured defaults. To continue in
an existing worktree, use **New thread in this worktree** from the branch toolbar.

When you change a new thread's project, iglo.code stays in the current environment
if that project exists there. Otherwise it selects an environment that has it.

### Start without a project

A thread does not need a project. To start one without a project, click **or
start without a project** under a new thread's heading, pick **No project** from
the project menu in that heading or from **New thread in...** in the command
palette, or press `mod+alt+n`. It starts on your current machine; before sending, pick another machine
from the machine menu to move it there. To move a draft into a project, pick the
project in the heading.

Each thread without a project works in its own folder under `~/.iglo.code/scratch` (the
`scratch` folder of your iglo.code data directory), named after its date, the first words
of its first message, and a short id, like
`2026-09-25-convert-these-pngs-to-webp-a1b2c3d4`. Deleting a thread keeps its
folder, so the files the agent wrote stay until you delete them. Branch, worktree, and diff controls stay hidden because
these folders are not Git repositories. This is unavailable when the data
directory itself sits inside a Git checkout.

When the work grows into something real, pick **Turn into project** from the
thread's menu. The thread's folder becomes a project where it is, so nothing
moves and the agent keeps working in the same place. Other threads in that folder
move with it. Rename the project in its settings, and use **Initialize Git** in [Git actions](./source-control.md#show-git-actions) to
get branch and diff controls.

### Start in the background

Press `Cmd+Enter` on macOS or `Ctrl+Enter`
on Windows and Linux to start a new thread and immediately open another draft. The
next draft keeps the workspace mode and base branch you selected. With **New
worktree**, each background submission creates its own worktree.

In an existing idle thread, the same shortcut sends and opens the next thread in the
list, or a new thread after the last one. If your send shortcut already requires
`Cmd+Enter` or `Ctrl+Enter`, add `Shift`.

To send the same prompt to several models, **Shift-click** models
in a new thread's model picker to add or remove them. A regular click returns to a
single model. Choose a base branch and send. Each selection starts a separate thread
and worktree while you stay in the new thread composer. This requires a Git project.

### Move a thread between projects

Open a thread's menu — right-click its sidebar row or use the chat header's menu — and
choose **Move to project** (in the sidebar it sits under **Organize** when there are
other organize actions), then the destination, shown with its name, project color,
and folder. The thread moves to that project's section, its scheduled tasks follow
it, and from then on it works in the destination project's folder. Nothing is
deleted: the conversation is unchanged, and files written in the old folder stay
where they are. The saved branch and pull request links belonged to the old
repository, so the thread starts fresh in the new one. The choice is unavailable
while the thread is working, so finish or stop it first. A move can be undone for a
few seconds from the undo notice, which also restores a worktree thread's branch
and pull request links. For a No-project thread whose own folder should become a
project, use **Turn into project** instead.

If a turn fails because the thread's folder is missing, sending pauses and the end of
the conversation offers recovery: **Change project folder** points the project at a
folder you pick on the thread's machine (for a thread in a missing worktree, **Choose
folder** changes only that thread), and **Continue without project** moves the thread
to an empty No-project folder. If you restore the folder yourself, use **Check again**.

## Pin and reorder threads

Pin a thread from its menu to keep it above your active work.

Unpinning, settling, snoozing, and archiving a thread each show
a notification with **Undo** for five seconds. Undo restores the thread's previous
state, including its pinned position, and reopens an archived thread you were
viewing. Discarding an unsent draft from the sidebar works the same way: Undo brings
back its text and attachments. `mod+z` triggers the most recent Undo, even from the composer; see
[Keybindings](./keybindings.md#commands-with-special-behavior).

You can also drag files from your computer onto any thread row:
the thread opens and the files are attached in its composer, ready for
your next message. The same per-message file limits apply as when attaching
files directly; see [Attach files](./composer.md#attach-files).

Pinning or unpinning a thread keeps the sidebar at your current
scroll position instead of following the thread to its new place in the list.

Pinning does not prevent automatic settlement. Settling a thread removes its pin.

Drag a thread between sections to change its state. Drag a thread up into
the pinned section to pin it at the spot you drop it; drag a pinned thread down into the active
list to unpin it. Dragging a thread onto the **Settled** header settles it, and dragging a settled
thread into the active list un-settles it. A snoozed thread can be dragged out of the snoozed
shelf, which wakes it, but threads cannot be dragged into the shelf because snoozing needs a wake
time. Dragging a pinned thread out of the pinned section does not ask for unpin confirmation.
Pinned and active boundary labels appear only while dragging, without moving the rows. The
other rows slide aside to show where the thread will land. When you cross into another section,
the dragged thread shows the action the drop performs, with its icon: **Pin**, **Unpin**,
**Settle**, **Un-settle**, or **Wake**. Its status and hover actions hide during the drag. A pinned
thread keeps its pin only while it stays in the pinned section; once it leaves, the badge takes
over. Reordering within the same section shows no badge. When there are no pins, drag to the top
edge to pin a thread. Section labels stay readable for the whole drag, and the section the
thread is over takes the accent color. Section labels also
identify empty sections and a collapsed settled shelf.

Drag within the pinned or active section to change its order. Other rows slide aside to show the
spot where the thread will land. Drops into either section keep the position you choose.
**Move up** and **Move down** are also available in the thread menu. The server
saves the order, so it survives a refresh and appears on your other connected devices.

The list also animates section changes made with thread actions such as
**Pin**, **Settle**, and **Snooze**. These transitions respect your system's reduced-motion
preference. While dragging, rows follow the insertion gap without replaying a second transition
after the drop.

New threads appear above the active threads you have arranged. Settling clears a thread's active
position, so using **Un-settle** returns it to the top. Pinning and snoozing preserve its active
position until you move it again. Thread activity does not change the order. The settled shelf
continues to use settlement time.

If dragging is unavailable for one environment, update the iglo.code server running in that
environment. Pinned and active reordering require server support. Threads from older servers keep
their default order until the server is updated.

To generate a fresh title from the conversation, open a thread's menu and choose
**Regenerate title**. The action is unavailable while title generation is in progress
or when the connected environment needs a server update.

To change how titles are written, add **Thread title instructions** in **Settings → Threads →
Text generation**, under Advanced, such as a length limit or an identifier to put first. They apply to new and
regenerated titles. Select a project to give it its own instructions.

Agents connected through iglo.code can use the same server-owned metadata workflow to
rename a thread, regenerate its title, or link and unlink a pull request. These changes
appear on every connected client without requiring the originating browser to remain
open.

### Fold working threads (beta)

Threads that are working or waiting on work they will resume from move into a
**Working** section below the active list. It starts expanded; collapse it from its header.
That includes subagents, watched pull requests with checks still running, Claude monitors,
`sleep` timers, and background commands or other monitors the agent says it is waiting on. A dev server or other process an agent leaves running does not keep a thread
there. A thread returns to the top of the active list when it finishes, fails, or needs an approval or
answer. The Working section lists the thread you last sent work to first. Pinned threads stay in
the pinned section, and threads in a group (beta) stay with their group.

This is on by default. Turn it off with **Settings → General → Working section**. Each device keeps its own
choice.

Drag a thread in the active list to change its position. A thread that returns from **Working**
goes to the top of the active list; the other threads keep their order.

### See scheduled tasks

The **Scheduled** section, below **Working**, lists the scheduled tasks for the projects the sidebar
shows, soonest run first. Each row shows when it runs next, or **Listening** for webhook tasks and
**Paused** for tasks you turned off. A red clock means the last run failed. Click a task to open it beside the sidebar, like a
thread: turn it on or off, run it now, or edit and save it there. Create tasks in
**Settings → Scheduled tasks**.

### Switch projects

The left rail of the sidebar lets you switch between projects quickly. Pinned projects come
first, then the rest by their latest activity, yours or an agent's. Each machine's **No project**
shares one icon.
Below **All projects**, the bell lists every thread that needs you, from any project: a question
or approval waiting, a failure, or a usage limit. Its red count shows how many.
Click any project icon to switch the sidebar to that project, or click the top **All projects** icon to show
threads across all projects. **Shift-click** a project icon or press **Shift-Enter** on a focused project to toggle multi-project selection. Opening a thread from another project, such as from a link or the command palette, adds its project to the selection. Right-click a project
icon to pin it, open its settings, or copy its path. A short mark beside an icon means a thread there finished
unread, a red count shows how many threads need your input or failed, and a blue dot means work is running.

Projects with no activity for a week settle off the rail. Change or turn off the wait in
**Settings → General → Auto-settle inactive projects**. To settle
one now, right-click it and choose **Settle project**. A settled project comes back as soon as
something happens in it, and pinned projects never settle. The button at the end of the rail lists
settled projects. Pick one to open it; to keep it on the rail, right-click its icon and choose
**Un-settle project**.

### Thread groups (beta)

Thread groups are on by default. Change **Settings → Labs → Thread groups** on each machine for all its connected browsers. A group keeps threads with a shared goal together in the sidebar. Its threads can be in different projects and on different machines.

**Add to group** and **Move to group** hide a group once all its threads are settled. Reopen a thread to list the group again. Typing a listed group's name joins it. Typing a settled group's name creates a separate group.

- **Add threads**: Open a thread's sidebar menu and choose **Add to group…**. When the menu has more organize actions, it is under **Organize**. In the dialog, pick a group, or type a name and click **Create group**. **Remove from group** takes a thread out.
- **Add several threads**: Select the threads and right-click one of them. Choose **Add to group**, then pick a group or **New group…**. When there is no group to join, **Add to group…** opens the same dialog. In both menus, **Add** becomes **Move** when the thread, or any selected thread, is already in a group.
- **Start a thread in a group**: Choose **New thread in group** in the group's **⋯** menu. It opens a draft that joins the group when you send it. When the group's threads are in more than one project or on more than one machine, pick where the thread starts. The draft is separate from the project's normal new-thread draft.
- **Drag**: In **Pinned** and **Active**, drop a thread on a group's heading or between its threads to add it. Drag a thread out of the group to remove it. Drag the heading to move the whole group. In **Active**, groups list above ungrouped threads.
- **Threads an agent starts**: When a thread starts another thread, the new thread joins its group. If the first thread has no group, both join a new group named after it. This also applies to a thread started on a linked machine when both machines have the setting on. A fork joins the group of the thread you forked, and a thread with no group joins a new group with its first fork. Subagents, side chats, delegated tasks, and workflow steps do not join groups, and a thread one of them starts gets no new group. A thread you take out of a group stays out. If you take the first thread out, the next thread it starts joins a new group with it.
- **Ask an agent**: Agents can read each thread's group and add or remove threads, on this machine and on linked machines. Ask one to organize your threads, or schedule a task that keeps them organized. Agents can also choose an icon for a group.
- **What each row shows**: Grouped rows follow your sidebar row settings and show the provider icon without the model name.
- **Collapse a group**: Click its heading. Groups in **Snoozed** and **Settled** start collapsed. A collapsed group shows its most urgent thread status in place of the count. Working and waiting threads take priority over unread results. The thread you have open stays visible. Each device remembers which groups you opened or closed.
- **Act on the group**: Right-click the group's heading or open its **⋯** menu. It ungroups the group's threads, or opens **Edit group** to change its name and icon. Pin, settle, reopen, snooze, and wake act on the threads under that heading. **Unpin group** in **Pinned** unpins every pinned thread in the group, also threads in other projects and snoozed threads. Snoozed threads stay snoozed. A group with threads in more than one section has a heading in each. Each thread still has its own menu and hover controls. **Settled** lists a large group one page at a time: a count such as **10+** means more of the group's settled threads are below **Show more**.
- **Order**: A group stays in place while its threads run, ask for input, or finish, also with the **Working** section on. The first thread in the group lists first, and new threads join below the others. Snoozed and settled threads stay in their sections.
- **Snoozed groups**: A thread you add to a group whose open threads on that machine are all snoozed is snoozed with them, until the latest wake time set when it joins. Settled and archived threads do not count, and a thread that waits on you stays awake.

While the setting is off for a machine, its threads list as normal threads on every device, and its agents cannot see or change groups. The threads keep their groups, which show again when you turn the setting on. A group with threads on several machines shows only the threads from machines that have it on.

Threads on a machine with an older server cannot join a group until you update it. Rename and ungroup do not reach archived threads, or older settled threads this device has not loaded.

### Group threads by project (beta)

Turn on **Settings → Labs → Boring sidebar (group by project)** to put active
threads in a folder for each project. Pinned projects come first. A project with no active
threads has no folder unless it is pinned or you pick it in the project switcher. An archived
project's folder comes last and shows only while it has active threads. Click a folder to open or
close it. A closed folder shows how many threads it holds, and a dot when one of them
needs you. Use the pen button on a folder, or right-click it, to start a thread in that project.
Pinned threads stay above the folders, and Snoozed and Settled stay below them. In this mode you
can drag a thread onto the composer to mention it, but not within the sidebar, and the Working
section is off. Drop a thread on another project's folder to open **Move to project…** with that
project first. Each device keeps its own choice.

To reorder the folders, set **Settings → General → Project order** to **Manual**, then drag a
project heading onto another heading to move the folder and its threads. Pinned projects stay
above unpinned projects.

## Settle finished work

Choose **Settle thread** from its menu to move finished work out of the active list
without deleting the conversation. **Un-settle thread** restores it to active work
and prevents automatic settlement until new activity resumes the usual rules.
Manually settling an idle thread dismisses unanswered async questions without
sending an answer or restarting the agent. Settling also closes the thread's
terminals that wait at an idle prompt, and keeps their output. A terminal that
runs a command, such as a dev server, stays open unless its action has **Stop this action
when the thread settles** enabled in Settings > Projects > Actions. You can also set
`"stopOnSettle": true` on a `iglo.code.json` action and import it there. Start the command through
that action so iglo.code can stop its terminal and child processes. Commands started through an
agent's own shell tools are managed by the provider.

A dev server or other command an agent left running stops after an hour without chat activity, to
free memory. Commands the agent is waiting on, pinned threads, threads with automatic
settlement turned off, and a subagent's thread while its parent is still open are left alone. The chat notes what stopped, and **Turn it back on** runs the
command again in a new terminal. Change the delay or turn this off with **Stop idle background
processes** in Settings > Threads.
You can settle or snooze a thread while its environment is offline. The thread shows
**Pending**, and the change is sent when the environment
reconnects. Undo, Un-settle, or Wake before then cancels it. If the thread changed there in
the meantime, the environment's state wins and your change is dropped. A thread with a
pending settle cannot be snoozed until it syncs.

To reclaim disk space from settled work, turn on **Run in the thread's worktree when the
thread settles** for one of the project's actions, or set `"runOnSettle": true` on a
`iglo.code.json` script, for example `cargo clean`. It runs each time a thread in its own
worktree settles, manually or automatically, even if a terminal there still runs a
command such as a dev server. Threads in the project's main checkout skip it. Its terminal
closes when the command succeeds and stays open when it fails.

Press a thread's **Settle** button and drag up or down to
settle every thread in that section between it and the one you release on.
The **Un-settle** and **Wake** buttons work the same way in their sections.
Press `Escape` while dragging to cancel.

![Dragging down from one thread's Settle button selects the threads below it; releasing settles all of them and the Settled count goes up](./images/drag-to-settle.webp)

By default, environments settle inactive threads after seven days and settle
threads whose pull request merged. A closed pull request can also settle an idle
thread. An empty thread's inactivity counts from when it was created. When an agent merges a pull
request or is woken by its merge or close, it can keep the thread open if work or a question for you is left.
Work in progress, pending questions or approvals, and background work the agent
is waiting on prevent automatic settlement. An open pull request does not prevent inactivity
settlement unless you turn on **Keep threads with a PR** in **Settings → Threads**,
but an old closed or merged pull request does not settle work you
resumed after it closed. Your own messages count as resuming, and so does a
message an agent sends with `thread_send` or `iglo.code thread send`. A turn that finished
background work or a pull request watch starts on its own does not.

To keep one thread out of the settled shelf no matter how long it sits idle, click its title
above the chat, choose **Auto-settle behavior**, and pick **Never**. The current option is checked. Pick
**Follow settings** to return to the rules in **Settings → Threads**. While those rules are off,
a thread on **Follow settings** does not settle automatically either. Manual settle, snooze, and
archive still work while it is set to **Never**.

Change these rules in **Settings → Threads**.
They continue to run when your apps are closed. Choose an environment at the
top to change only its rules, or **All environments** to update connected environments together.
Mixed values show where the selected environments disagree. Offline environments
and older servers keep their previous values. Changing a rule does not reopen
already settled threads.

### Settle or archive

Settle is for work that is done for now. A settled thread stays in the sidebar's Settled
section and in search, and a message to it, from you, an agent, or a scheduled task, makes it
active again. Archive is for work you want out of the way. An archived thread leaves the
sidebar and search and shows only in **Settings → Archive**, where you can unarchive or
delete it. It refuses new messages, including ones from agents and scheduled tasks, until you
unarchive it. Removing a project deletes its threads either way.

A scheduled task that posts into one thread keeps running after you archive that thread, and
each run fails. Settle the thread instead, or move or pause the task in **Settings → Scheduled
tasks**.

## Link a pull request

The server finds the PR for each unsettled thread's saved branch, even when your
apps are closed. Settled threads keep their saved links. Update the server if
automatic branch links do not appear.

Right-click a pull request link in a thread and choose
**Link to thread** to select a different PR. Use **Unlink from thread** on the
same link to return to the branch PR, if one exists.
The linked pull request participates in automatic settlement.

Merging or closing a pull request settles the thread only if you opened it there, checked it
out there, or linked it yourself, and the same goes for other pull requests in its stack. While any linked pull request is open, merging or closing another one does not
settle the thread.

An agent can also designate a PR for review when it launches a dedicated thread. That PR can settle the review thread even in a separate worktree. A fork keeps the PR link but loses the review designation. Asking for a review in an existing thread or having the agent link a PR for context doesn’t give it that designation.

## Find and reference work

Open the command palette with `Cmd/Ctrl+K` to search threads
across connected environments by title, branch, pull request, or project.
Threads you open often or recently rank higher, and for three weeks the thread
you last picked for a query ranks higher when you type that query again.
Threads whose messages contain all your words appear below, under **In
messages**, and open at the matching message. Message search needs at least
one word of three or more letters, or two for Chinese, Japanese, and Korean.
Put a search in double quotes, such as `"missing position files"`, to find only
titles and messages that hold those words together, exactly as typed.

Use **Settings → Keybindings** to find or customize shortcuts for searching files
and copying a thread reference. A copied reference uses the thread's pull request
link when available, otherwise a link to the thread, which opens it from anywhere
you paste it and pastes into a composer as a thread chip (see
[sharing a thread](./prompt-links.md#share-a-thread)). To copy the thread even
when it has a PR, choose **Copy link** from its context menu.
**Copy other → Thread ID** copies the bare ID for scripts and the `iglo.code` CLI. See
[keybindings](./keybindings.md) for custom configuration.

## Inspect agent work

**Limited** means the provider stopped on a usage or rate limit. The conversation
keeps the provider's explanation. Retry after the limit resets, or switch to
another provider instance.
Press **Resume** in an empty composer to continue a limited or interrupted turn
manually when the provider supports native continuation, or send a message to continue.
Do this when the provider reports no reset time, because nothing continues the turn on its own.
Queued messages stay saved while the limit blocks the thread. They run after
the continuation finishes. If the queue was held by a restart, resume it then.

When the provider reports a reset time, choose **Resume at reset** to schedule a
continuation. You can cancel it from the thread. **Resume after usage limits**
in **Settings → Threads** schedules this for every limit stop and is on by
default; turn it off to choose per thread.
The environment must be running when the reset arrives; it resumes overdue
continuations after a restart. Stopping the thread, sending a new message,
archiving, or settling it prevents a pending continuation from starting.
Automatic settlement leaves the thread alone until its continuation runs, and a
delegated task paused this way stays working for its parent instead of failing.

Choose **Snooze until reset** to hide the thread until its allowance returns.
Snooze and auto-resume are independent: snooze alone wakes the thread without
sending a message; enabling both wakes and continues it. **Wake now** cancels
the snooze. Enable **Snooze until limits reset** in thread behavior settings to
snooze limit stops by default. Providers without a reset time offer manual
retry and the normal snooze choices.

**Hide quota-exhausted models** in **Settings → Threads** treats models whose
usage limit is exhausted as unavailable to agents whenever the time until reset
exceeds **Reset grace window (minutes)** (60 minutes by default, or unknown).
Affected models are removed from agent capability lists and blocked for new
agent launches, while models whose quota resets within the grace window or
belongs to a separate healthy pool stay available. Once the reset enters the
grace window or fresh usage limits show available quota, the models return
automatically. Set the grace window to `0` to hide exhausted models immediately,
or turn the setting off to disable automatic hiding. Scheduled tasks for future
runs can still be created or updated with any configured model.

Use **Agents**, **Lineage**, or the right panel's **Subagents** tab to follow
work delegated to subagents. With proactive panels on, the **Subagents** tab opens
when a subagent starts; after you close it, it stays closed until another one
starts. Click a subagent or its conversation card to open it in the right panel,
beside the thread you are in. See
[Open a thread beside the one you are in](#open-a-thread-beside-the-one-you-are-in).
Stop on a thread also stops the subagents it delegated to.
Before archiving the parent, wait for its delegated tasks to finish or cancel them.

Subagent threads started by the agent can't take messages; message the parent
thread instead. When such a subagent needs an approval or an answer, the parent
thread asks for it.

Expand a tool call in the conversation to see its full command and output.
Summaries shorten shell wrappers and can still describe the latest call after it
finishes; the call's own result shows its status.

The thread details card lists the local servers that the
thread's terminals or its Claude agent started, with their ports. Not every one
serves a web page. A server the agent started stays listed after the agent's
turn ends.
Select a server to open it in the browser panel. **Stop** ends the server's job
and keeps the agent, the terminal, and iglo.code running. Stop needs terminal
access to the environment.

To choose what the thread details card shows, right-click the card or open
**Settings → Appearance → Thread details**. [Git actions](./source-control.md#show-git-actions)
is hidden by default. Hidden rows keep their keyboard
shortcuts, such as Open in editor and project scripts. **Reset to default** brings
back the standard rows.

## Open a thread beside the one you are in

A subagent, a side chat, and a
[thread on a linked machine](remote-access.md#read-a-linked-machines-threads)
all open the same way. Click one to open it as a tab in the right panel, so the
thread you are in stays in view. Hold ⌘ (Ctrl on Windows and Linux) while you
click, or middle-click, to open it in the main view instead. With the keyboard,
Enter and ⌘/Ctrl + Enter do the same. Right-click for **Open in side panel** and
**Open in main view**.

To make the main view the place a plain click opens them, set **Settings → Chat →
Open subagents and side chats in** to **Main view**. The modifier then opens
the side panel.

From a tab, **Open in main view** at the top of the tab, or in the tab's
right-click menu, moves it to the main view. The bottom of the view depends on
the thread: a side chat or a subagent you delegated has a composer, a subagent
the agent started is read-only, and a thread on a linked machine is read-only
with **Connect to interact**.

Other thread links open in the main view as before.

## Side chats

A side chat lets you ask a question about a thread without adding to it. It starts
with what the thread knows, and the thread keeps working while you ask.

Start a message with `/side` or `/btw`, then your question.
You can also choose **Side chat** from the **+** menu in the right panel. The side
chat opens as a tab there, with its own composer. To ask about a passage, select text in an assistant
message or an HTML preview in the chat and choose **Ask in side chat**: a new side chat opens with the selection quoted
in its composer, and nothing is sent until you send it. The action shows once the
thread's worktree is set up. Side chats do not show in the
sidebar. Find one again under **Side chats** in thread details, where it opens
[like a subagent does](#open-a-thread-beside-the-one-you-are-in).

A side chat works in the same folder as the thread and starts with the permissions,
model, and reasoning level shown in the thread's composer, including for its first
reply. Change them for an individual side chat in its composer. Later changes to the
parent do not change existing side chats.

Side chats stay in their original project. To continue in another project, choose
**Fork from this response** under a reply, then move the new thread.

To use what you learned, choose **Add to chat** at the top of the side chat, or type
`@` and a word from its title in the thread's composer. The thread's message gets a
link to the side chat, and the agent reads as much of it as it needs. This works
while the thread is busy, once you have sent a message in the side chat. An agent on
an external OpenCode server cannot read the link, so put the details in your message
instead.

Closing a side chat you never sent a message in deletes it. To delete one you used,
choose **Delete** at the top of the side chat. Deleting a thread also deletes its
side chats. Archiving a thread also archives its side chats and stops their work, and
unarchiving the thread brings them back.

## Snooze until later

To change the choices in the snooze menu, open **Settings → Threads → Snooze options**.
Each option is a duration, such as 3 hours, or a time on a day, such as 9:00 PM
tomorrow. A weekday means the next one after today. Menus list the options soonest
first and hide a today option after its time passes. Saved with **All environments**
selected, the options apply to every connected environment.

Choose **Snooze → Custom…** from a thread's menu to pick a date and time in your
local time zone, or a duration in minutes, hours, or days. Durations start when
you confirm; one day means 24 hours. You can also snooze
several selected threads together. **Snooze → Indefinitely** keeps a thread snoozed
until you wake it. Choose **Wake thread** to bring a thread back early.

A snoozed thread keeps working and stays hidden until its wake time, even while
its agent wakes itself for background work. It comes back early for an approval,
a new question, a failed run, or a message or answer you send. You can snooze an existing
question and answer when the thread wakes; the question stays unanswered.
