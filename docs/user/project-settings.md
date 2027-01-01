# Project settings and scheduled tasks

The "Applying settings for …" sentence at the top of Settings selects a project and machine. **All environments** changes connected machines only. **Mixed** means they disagree. Choose the layers icon to inspect overrides or **Apply to all** to copy a value to every connected machine. **Inherit** falls back from project to environment, then [`iglo.code.json`](./iglo-code-json.md), then built-in defaults. Appearance and confirmations don't use this selection.

In **Settings → Projects** pin, archive or restore a project, or right-click its icon in the project rail to pin it. Connect every machine with that project first. Archiving keeps threads, files and settings. Without an image, a project's icon is a two-character monogram from its name.

## Worktree settings

In **Settings → Worktrees**, choose branch naming, submodule depth and the location for new worktrees (by default the `worktrees` folder of the iglo.code home). If a folder inside another repo can't start a worktree, add the repo root or initialize and commit a separate repo there.

For sparse checkout set `worktreeSparsePatternsPath` in `iglo.code.json` to a repo-relative file of non-cone Git patterns (Git 2.35+). Select **Skip** for submodules to avoid initializing excluded ones. See [multi-repo projects](./multi-repo-projects.md).

### Fast worktree checkout

Turn on this beta for each machine in **Settings → Labs → Fast worktree checkout**. On Linux, iglo.code prepares the worktree while you type the first message and deletes an unused one after five minutes. On a Mac, it clones new worktrees from recent checkouts kept in the `caches` folder of the iglo.code home (Git 2.42+). Sparse checkouts, Git LFS and other filters, changed checkout settings and a different drive use Git's normal checkout.

### Storage cleanup

Automatic cleanup is **on** by default. Worktrees become eligible after two days of inactivity or one day after settlement, when merged or unchanged, or when their threads were deleted. Change the rules in **Settings → Worktrees → Cleanup** for one machine or all, or set a project to **Off** or **Custom**. The server checks at startup, when rules change and hourly. **Settings → Maintenance → Cleanup → Delete now** runs the rules immediately. Active sessions and shared worktrees are protected.

**Keep worktrees with local changes** defaults to **Nothing, save changes first**. Before removing a worktree for age, settlement or thread deletion, iglo.code commits tracked edits and untracked files under `refs/iglo.code-saved/<name>`. **Ignored files such as `.env` are not saved.** Restore with `git checkout -b <branch> refs/iglo.code-saved/<name>` and delete a saved ref with `git update-ref -d`. Worktrees with submodule changes or a paused merge or rebase stay.

- To keep the whole checkout choose **Uncommitted changes** (tracked edits and untracked files), **Edited tracked files**, or **Any local files** to include ignored files. Even kept worktrees can lose ignored `node_modules` and, except under **Any local files**, folders tagged with `CACHEDIR.TAG`. Reinstall dependencies manually.
- Sending another message recreates a removed worktree on its branch or commit. **Scratch files have no Git recovery.** Inactivity and settlement rules also apply to scratch folders unless they contain a repository or enabled scheduled task.
- Results list folders that no thread uses. An unused Git worktree is removed under the same rules, unless it has commits on no branch. Remove other folders yourself.

## Keep the default branch current

Enable **Settings → Source control & issues → Automatically pull** for clean default branches with an upstream. Local changes or commits block the fast-forward, and so does an ignored file that the new commits would replace.

## Scheduled tasks

Open **Settings → Scheduled tasks**. Choose a new thread each run, continue one conversation or start fresh in the same thread. **Queue** waits for an active turn. **Steer or start** sends during it where supported. Settle the target to hide it. Archiving blocks runs and deleting it deletes bound tasks. With [Workflows](./workflows.md), a task can also run a saved workflow.

- **Once** uses your local time and catches up when the server returns. Recurring fixed times use the environment's time zone. A slot more than ten minutes late is missed.
- Use **Run now** to test (except webhooks). Pause or resume from the list. Successful silent checks can settle without a notification, unless the thread is pinned, snoozed, watches a pull request or waits on you.
- A task bound to a thread uses that thread's model. Changing the task's **Model** also switches the thread, so wait until it is idle.

### Recurring automations

A task bound to a thread keeps one outstanding automatic check. While it is queued or working, later slots share it instead of adding copies. Edits apply to the next check. **Run now** always adds a request. **Queued** and **dispatched** describe sending the prompt, not finishing the work. Pausing or deleting a task leaves already queued messages in place for you to review or remove.

### Webhook automations

Choose **On webhook** as a task's schedule to trigger runs from external services (e.g., GitHub PR or CI events). After you save, the editor shows the URL's path. iglo.code does not publish the environment to the internet, so a sender outside your network needs a public address you set up yourself with that path appended. Click **Rotate** to invalidate and replace the URL.

- **Prompt placeholders**: Insert `{{body.path}}`, `{{headers.name}}`, `{{query.name}}`, `{{body}}`, or `{{request}}`. Missing values render empty.
- **Untrusted input**: Values are wrapped in `<webhook-data-…>` tags, and `$`/`@`/leading `/` tokens can't invoke skills or commands. The agent can still follow what the text says.
- **Signatures**: Enable **Require signature** to verify HMAC signatures (for GitHub, keep `x-hub-signature-256`, hex, and `sha256=` prefix with the same secret and `application/json`). Without one, anyone with the URL can start a run.
- **Filters**: Add conditions (using paths without braces, e.g. `headers.x-github-event` equals `pull_request`, or `body.action` is one of `opened, reopened`). All filters must match; other requests are logged as **Filtered**.
- **Deduplication & coalescing**: Set a **Duplicate request key** (e.g. `{{headers.delivery-id}}`; ignores repeats for 7 days) or a **Coalesce key** with a 10–3600s window (default 120s; runs once with the latest payload when the window closes). Coalesced updates are rate-limited to 60/min (`HTTP 429`).
- **Offline delivery**: An offline environment returns an error, so redeliver from the sender. Set **Skip requests older than** to ignore late ones.
- **Debugging**: Open **Deliveries** from a task's menu to inspect recent payloads and rendered prompts.
