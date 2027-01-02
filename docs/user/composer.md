# Messages and context

## Unsent drafts

A message you leave unsent, in a thread or a new one you haven't started, appears on your other devices with its images, files and context chips, and clears everywhere once you send it. A new thread brings its project, model, permissions and workspace. Later edits carry the message and project. New threads on a pull request or existing worktree stay on their device.

A file that hasn't finished uploading shows on your other devices as **Still on your other device**. You can keep writing there, but to send, let the upload finish on the first device or remove the file. Files in a draft don't expire.

If you edit a draft on two devices at once, iglo.code joins the changes, or keeps both versions, one after the other, if you changed the same words. Attachments added on either device stay, and removed ones stay removed. Text from another device waits until you pause typing or finish dictating. **Everyone who can send messages on a shared environment sees its drafts.** Guests don't.

Stashed prompts and unsent replies on the **Bots** page stay in the browser where you wrote them.

## Attach files

Drag, paste or pick up to 100 files. Uploads start immediately on the thread's machine. Wait for them to finish before sending or reloading.

- Images allow 10 MiB each and 80 MiB total. HEIC and HEIF photos are converted to JPEG, and larger photos are resized to fit. Other files allow 50 MiB each, up to 2 GiB for an environment on this computer or one you reach directly over Tailscale. Provider limits still apply. Most agents get a video path. [Antigravity](./providers-antigravity.md#skills-and-attachments) can send video to Gemini.
- When answering an agent's **question**, choose **Attach files**, or paste an image. Only custom answers support files. The 100-file limit covers the entire set of answers. The agent gets saved paths.
- Messages allow 120,000 characters. Pastes of 32 KiB or more become files. `Cmd/Ctrl+Shift+V` pastes inline and **skips [secret detection](./secrets.md)**.

Open a file chip to preview. **Unlock** uses the password on your device. Save a copy before the host file moves or disappears. Right-click media to save it or copy its path or URL. HTML and PDF files open as rendered pages, and a ZIP up to 50 MB opens as a folder list. Pause a video for **Copy video frame**.

## Reference work

- Select text in one reply, an HTML preview or an expanded plan and choose **Cite**. Select the quote to add a comment. Change live formatting in **Settings → Chat → Rich text composer**.
- Type `@` for a thread, project path or model. A mention leaves the workspace and model unchanged. Agents read referenced threads on demand. You can also drag threads from the sidebar onto the composer. A thread from an unlinked environment attaches a transcript instead.
- Type `#` to browse the project's newest pull requests, or add a PR number or search term.

## Send while the agent is working

Choose **Settings → Chat → Follow-up behavior → Queue** for the next turn or **Steer** to change the current one where supported. For the opposite action, press `Cmd/Ctrl+Enter` (add Shift if that's your send shortcut). On touch-first devices Enter starts a new line, so tap **Send**.

### Queued messages

Find queued messages at the end of the conversation as dashed messages. **Edit** preserves your draft. **Remove** cancels. **Send now** steers immediately, except for slash commands that must wait. `Option/Alt+Up` at the start of the draft edits the newest queued message. `Ctrl+Enter` outside a text input sends the oldest one now.

After a stop, a restart, or **Edit from here** on a turn that hit a usage limit, queued messages keep their order and are held. Choose **Resume** in an empty composer to release them.

If a provider reaches its usage limit, pick a model from another provider and choose **Resume** or **Send now**. Messages queued for the limited provider then run on the one you picked.

## Prompt stash

`Cmd/Ctrl+S` stashes a draft after uploads finish. Press it in an empty composer to restore. Uploaded files require the original environment and expire after 24 hours. Choose **Attach again** if needed. Use Up and Down in an empty composer to recall sent prompts.

## Edit an earlier prompt

Choose **Edit from here** beneath a sent message. **Revert and keep changes** rewinds the conversation and preserves files. **Revert files too** restores the checkpoint, **discarding your own later edits**. It requires an unshared worktree. Rewind needs provider support and can't undo external actions.

## Commands and skills

Type `/` for commands or `$` for [skills](./tools.md). Use `:skill-name` to insert a local skill's instructions as editable text, and `$` for remote-only skills. Start provider commands at the beginning of a message.

- `/compact` reduces context where supported. `/clear` starts a new session with earlier messages still visible.
- `/fork` starts another thread through the last completed reply. Use [side chats](./thread-sidebar.md#side-chats) for a quick question.
- If a tool change hasn't applied, run **Restart agent session** from the command palette.
- Turn on **Context window** in **Settings → Appearance → Thread details** to see context usage.

## Goals

With Codex, Claude, Grok Build, and OpenCode 2.2.5+, send `/goal <criteria>` (for example, `/goal all tests in packages/api pass`) so the agent keeps working across turns until the goal is met.

- `/goal` shows the current goal; `/goal clear` removes it.
- Codex, Grok Build, and OpenCode support `/goal pause` and `/goal resume` (stopping pauses the goal).
- On Claude, stopping ends the current turn but keeps the goal active for your next message.
- Sending a new goal or `/goal resume` while working interrupts the current turn unless queued; `/goal clear` and `/goal pause` interrupt only when the agent is actively working on the goal.

## Custom models and defaults

Choose a default in **Settings → Threads**. A project's available default takes priority over the environment's. Without either, iglo.code tries your last selection. Add unlisted models in the provider’s **Models** section under **Settings → Providers** except for Antigravity.

Use Tab or Right Arrow to accept a suggested prompt or Escape to dismiss. Suggestions use your plan. Disable **Settings → Threads → Suggest next prompt** to stop requests.

## Switch providers

When switching providers or resuming a fork without native history, repeat essential constraints and reattach files. The new session gets selected history, prioritizing the original request and recent turns. It can retrieve older messages. Attachments and reasoning traces don't transfer. Set `IGLO_CODE_CONTEXT_HANDOFF_TOKEN_CAP` on the server to change the initial allowance (default 16,000 tokens, range 1,024–64,000).

If the chosen conversation has no room for the handoff, iglo.code starts a fresh provider conversation and sends your request there. Your request is never shortened. If it doesn't fit even then, shorten it or choose a model with a larger context. A [thread compaction model](./text-generation.md#carry-context-across-a-rate-limit-pause) can prepare a summary first.

## Activity log

Expand a step to inspect commands and output or **Open diff**. Under **Settings → Chat → Tool calls in chat**, hide successful calls or select **Zen** to hide intermediate messages too. Approvals, questions and errors remain visible. In summaries, waiting on a thread doesn't mean it finished, and an interrupt request doesn't mean it stopped.

**Settings → Chat → Screen reader announcements** reads progress. **Screen reader window title** exposes thread and project names on shared screens.

## Read replies aloud

In **Settings → Voice → Read aloud**, choose a device voice, download a model on the environment or select a paid provider. Cloud voices send reply text through your environment to that provider. Check local model licenses before commercial use. Choose **Read aloud** beside a reply to start or stop, or select text → **Read from here**. For dictation see [Voice input](./voice-input.md).
