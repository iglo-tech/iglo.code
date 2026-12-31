# Antigravity

iglo.code runs Google's official Antigravity CLI (`agy`) on your environment. Choose **Set up** on Welcome or enable **Settings → Providers → Antigravity**. **Install Antigravity** runs Google's installer if `agy` is missing. Then choose **Sign in** and complete browser sign-in. For a remote host paste Google's completion code or full URL into iglo.code.

The default provider shares its Google login with `agy` in the terminal on that machine, so an existing `agy login` works without signing in again. Check it with `agy login --status` (1.5.28 or newer).

## Install and update agy

You can also run Google's installer yourself, then choose **Refresh provider status**:

```sh
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

iglo.code uses the `agy` on the environment's `PATH` or in `~/.local/bin`. Use **Command** to pin another executable, which you update yourself. Other installs update with `agy update` from the sidebar's **Update** button. Sessions need 1.5.1 or newer, and 1.5.12 or newer is recommended. You may need to sign in again after updating from a version older than 1.5.1. Running threads finish on their original version.

Earlier iglo.code releases downloaded their own copy. It still runs if `agy` is missing, but no longer updates. Install `agy`, then delete the old copy from iglo.code's `tools` folder.

## Sign-in methods

Choose **Sign-in method** in the Antigravity instance settings:

| Method                         | Credentials                                                             |
| ------------------------------ | ----------------------------------------------------------------------- |
| **Google account**             | Personal Google browser sign-in                                         |
| **Gemini Enterprise**          | Browser sign-in, GCP project, and GCP location                          |
| **Gemini API key**             | API key (no browser required)                                           |
| **Agent Platform / Vertex AI** | API key, or GCP project + location with Application Default Credentials |

API keys are stored outside `settings.json`, and ambient `GEMINI_API_KEY` / Google env vars do not override the instance's configured method.

## Permissions

**The default Google account also uses your terminal's Antigravity hooks and saved permission rules.** An action they allow can run without asking, even in Supervised mode. Check `~/.gemini/antigravity-cli/settings.json`.

## Skills and attachments

Project skills load from `.gemini/skills`, `.agents/skills` then `.agent/skills`. Global skills live in `~/.gemini/config/skills` or `~/.gemini/antigravity-cli/skills`. MCP servers in `~/.gemini/config/mcp_config.json` get up to 10 seconds to start before a session's first turn. If you have global hooks, plugins, MCP servers or automatic approvals, another available provider handles titles and commit messages.

Supported Gemini models take video directly. Audio (AAC, FLAC, MP3, M4A, MP4, OGG, WAV or WebM) requires a compatible runtime and up to 20 MiB per file. Images, documents and audio share 50 MiB per message. Other files pass by path.

Use `/compact` when your version offers it, or `/clear` for a fresh context.

For native `/goal`, **Stop** interrupts work and ordinary follow-ups wait for the turn to end. Goal status, pause, resume and clear are not supported. Tell Antigravity to drop the goal before starting another task.

## Multiple accounts and removal

On Linux, add a separate Antigravity instance in **Settings → Providers** for each Google account. On macOS, `agy` shares one Keychain login across profiles.

| Action                              | Effect                                                                                                                           |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **Disable**                         | Stops sessions; keeps saved login and history.                                                                                   |
| **Sign out** (or `/logout` in chat) | Stops sessions and removes saved login; keeps history. For the default account this also signs out the terminal, and vice versa. |

If you only signed in through an earlier iglo.code release, sign in once more. Continuing an older thread copies its conversation to `~/.gemini` and keeps the original, so your threads can also appear in `agy`'s conversation list.

## Usage and troubleshooting

For **Usage → Limits** enable [usage access](./usage.md) with a Google sign-in and Antigravity 1.5.22+. Refresh provider status after updates. Check [account plans](https://antigravity.google/docs/plans) for subscription errors. If background commands outlive their threads on macOS or Linux, set `IGLO_CODE_ANTIGRAVITY_SHARED_PROCESS=0` on the instance.
