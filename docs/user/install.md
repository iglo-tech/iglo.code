# Install iglo.code

iglo.code runs coding agents on your computer and serves the web app that controls them. This [fork](./faq.md#what-is-iglocode) has its own `iglo.code` command, `~/.iglo.code` home directory and default port 4773, so it runs side by side with T3 Code.

Install the command below on the computer with your code and run `iglo.code`. On the Welcome page choose **Set up** for one [provider](#providers), install it if needed and sign in. Choose **Start**, open a folder and select [New thread](./thread-sidebar.md#start-a-thread).

## Requirements

macOS 13 or newer (Apple silicon or Intel) or Linux (x64 or arm64). Windows is not supported. Release archives include the Bun runtime, so Node.js and npm are not required. Provider CLIs keep their own prerequisites.

## Command line

On Apple Silicon Macs and Linux x64, install the [latest release](https://github.com/iglo-tech/iglo.code/releases/latest) to `~/.local/bin`. On Intel Macs and Linux arm64, [run from source](#run-from-source).

```bash
curl -fsSL https://raw.githubusercontent.com/iglo-tech/iglo.code/main/scripts/install.sh | sh
```

Set `IGLO_CODE_CHANNEL=nightly` for nightly builds or `IGLO_CODE_VERSION=<ver>` to pin a version. The installer leaves an existing `iglo.code` that it did not create alone and stops.

Run `iglo.code` to open the web app, `iglo.code serve` for a headless server or [`iglo.code up`](./remote-access.md) for remote access. If a server already owns this data directory, use `iglo.code pair` to connect. Update with [`iglo.code update`](./updating.md). See the [CLI reference](./cli.md).

### Install the web app

In Chrome or Edge, use **Install** in the address bar or browser menu. In Safari, use **File → Add to Dock** on macOS or **Share → Add to Home Screen** on iOS. Browsers offer this only over HTTPS or on `localhost`, so on another device connect through [Tailscale HTTPS](./remote-access.md#tailscale-https).

### Run from source

Install the Bun version named in `.bun-version` and [Vite+](../operations/00_development.md#first-checkout), then run:

```bash
git clone https://github.com/iglo-tech/iglo.code.git
cd iglo.code
vp i
vp run --filter t3 build
bun apps/server/src/bin.ts serve
```

Add `--base-dir <dir>` to keep this server's data apart from an installed iglo.code and `--no-browser` to skip opening the web app. Update with `git pull` and a rebuild.

## Providers

In **Settings → Providers**, select the machine running your agents. Choose **Add provider** for another account.

| Provider           | Install and authenticate                                                                                                                | Guide                                     |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**          | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)             |
| **Claude**         | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)           |
| **Grok Build**     | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                     | [Grok Build](./providers-grok.md)         |
| **Antigravity**    | **Set up** on the Welcome page installs Google's `agy` CLI and signs in with Google.                                                    | [Antigravity](./providers-antigravity.md) |
| **OpenCode**       | **Install** in Settings runs [OpenCode](https://opencode.ai)'s installer, then run `opencode auth login`.                               | [OpenCode](./providers-opencode.md)       |
| **Kiro**           | **Install** in Settings runs [Kiro CLI](https://kiro.dev/docs/cli/)'s installer, then run `kiro-cli login`.                             | [Kiro](./providers-kiro.md)               |
| **Pi**             | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./providers-pi.md)                   |
| **Muse Code**      | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./providers-muse.md)          |
| **fx**             | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                   |
| **GitHub Copilot** | **Install** in Settings runs GitHub's installer for the [Copilot CLI](./providers-copilot.md), then sign in from Settings.              | [GitHub Copilot](./providers-copilot.md)  |
| **ACP Registry**   | Add other agents in **Settings → Providers → Add provider → More agents**.                                                              | [ACP](./providers-acp.md)                 |

**Install** runs the vendor's official installer on that machine, shows the command and its output, and links to the CLI where the installer put it. Provider settings show that path and version. **Update** uses whatever installed the CLI (Homebrew, mise or a global package manager), or the CLI's own update command. Grok Build updates with iglo.code.

iglo.code looks for CLIs on the server's `PATH`, plus `~/.local/bin`, mise shims, nvm's default Node, Bun, Volta, `~/.npm-global` and Homebrew. If it still can't find one, set **Command** to its absolute path on that machine.

Earlier releases downloaded their own copies of Antigravity and Codex. Such a copy still runs when the CLI is missing, but no longer updates. Once the device CLI works you can delete `tools/antigravity-acp` and `tools/codex` in the iglo.code home.

### Set up providers from an agent or the command line

An agent with full access can check, install, update, enable, and sign providers in or out, here or on a [linked environment](./remote-access.md#link-another-environment). For a browser sign-in it gives you the link and code to open. It can't enter passwords or API keys, and can't change the sign-in of the provider it runs on, because that stops the provider's threads.

From a terminal on the server:

```sh
iglo.code provider list
iglo.code provider install antigravity
iglo.code provider login antigravity
iglo.code provider check antigravity
```

- `update`, `enable`, `disable` and `logout` also work. Add `--environment <id>` for a linked environment and `--json` for scripts.
- `login --method <id>` picks a sign-in method. `login --paste` accepts the address of a redirect page that can't load, as on a remote server. Terminal sign-ins start only from **Settings → Providers**.

### See providers across linked environments

Run `iglo.code provider fleet` or ask an agent to see the CLI, version and missing setup for every linked environment. Each machine installs and signs in on its own.

### Provider check timeouts

If a working CLI times out, set `IGLO_CODE_CODEX_PROBE_TIMEOUT_MS=60000` on the server or in [`service.env`](./background-service.md#configure-the-service-environment) and restart. Replace `CODEX` with `CLAUDE`, `CURSOR` (Grok Build), `ANTIGRAVITY`, `KIRO`, `FX`, `PI`, `MUSE`, `OPENCODE`, `COPILOT` or `ACP_REGISTRY`.

## Import projects and conversations

Open **Settings → Projects → Import projects and their threads** on the right environment, or **Settings → About → Welcome page → Open**. Choose **Review all** for Claude Code, Codex and Pi sessions active in the last 30 days. Enable Pi under **Add more agents** first. For your home, Downloads or temp directory, add the folder as a project first.

Repeat for more than 100 conversations or 4 GiB per project. Import skips duplicates and inactive sessions older than 30 days. It also skips sessions over 4 GiB, 100,000 records or 32 MiB of retained history. Imported threads keep the first prompt and recent messages (200 total), omitting attachments and tool activity. For an old V1 database, see [V1 recovery](./updating.md#recover-v1-threads).

The Welcome page appears on a new installation. To bring over an existing T3 Code installation, see [Migrate from T3 Code](./migrate-from-t3-code.md).
