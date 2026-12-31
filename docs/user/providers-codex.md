# Codex

Choose **Set up** on the Welcome page or **Settings → Providers → Add provider → Codex → Sign in to Codex**. iglo.code installs the Codex CLI with OpenAI's installer if it is missing. For another device, enable device code sign-in in ChatGPT security settings and enter the displayed code on the linked page. Alternatively choose **Use API key** or run `codex login` on the host.

## Use multiple accounts

Choose **Settings → Providers → Add provider → Codex** for a second CLI login. Sign in on the host using a fresh directory.

```bash
mkdir -p ~/.codex_personal
CODEX_HOME=~/.codex_personal codex login
```

| Instance       | Config folder | Account folder      |
| -------------- | ------------- | ------------------- |
| Codex Work     | `~/.codex`    | _(leave empty)_     |
| Codex Personal | `~/.codex`    | `~/.codex_personal` |

![Settings → Providers with a Codex instance selected; its Config folder and Account folder fields are highlighted](./images/provider-instance-card.webp)

- Both instances must share the same **Config folder**. Keep the account folder fresh—don't copy your full Codex home into it.
- The second account needs file-based credential storage (`auth.json`); see [OpenAI's credential storage guide](https://learn.chatgpt.com/docs/auth#credential-storage).
- Use a separate **Config folder** (no account folder) if you want completely isolated sessions.

To switch accounts mid-thread, pick another compatible Codex instance sharing the same **Config folder** from the model picker.

## Connect with ChatGPT

**Add provider → Codex → ChatGPT account** runs the `codex` installed on that machine on your ChatGPT plan, or runs OpenAI's installer if there is none. Allow sharing of your ChatGPT plan when you sign in. Signing out stops running threads but keeps their history.

## Features and options

- **Persistent** reasoning can consume limits faster. New threads and delegated tasks start at `model_reasoning_effort` from `config.toml` when the model offers it, until you select a level.
- For supported accounts enable image generation in new sessions with `-c features.image_generation=true` in **Launch arguments**. For audio install and enable Sound and type `$sound`.
- MCP servers that need you show under **Needs attention** in **Settings → Tools**. Choose **Sign in**, approve in your browser and paste the redirect into **Finish sign-in**. An instance with its own home may need a separate sign-in.
- **Settings → Labs → Background compaction** prepares context during a turn. It requires remote compaction v2 and changes apply on the next turn.
- `/feedback <description>` uploads the conversation and Codex logs to OpenAI.

## OpenAI Chrome extension

Using your signed-in Chrome profile via [OpenAI's Chrome extension](https://learn.chatgpt.com/docs/chrome-extension) requires a browser connection for the Codex thread. If a thread reports `The browser access host is unavailable`, use Chrome from a Codex chat in ChatGPT on your computer. For remote environments, forward the remote page's port or use a reachable URL—iglo.code's built-in preview browser uses its own separate session.
