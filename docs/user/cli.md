# CLI reference (`iglo.code`)

The `iglo.code` command runs and manages iglo.code servers, the background service, remote access, threads, workflows, and diagnostics. Run `iglo.code --help` or `iglo.code <command> --help` for full flags.

See [Install iglo.code](./install.md#command-line) for installation.

## Running and connecting

| Command                                | Description                                                                                                                 |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `iglo.code [path]` / `iglo.code start` | Start a foreground server and open the web app (optionally in a project directory).                                         |
| `iglo.code serve`                      | Start the server without opening a browser (`--tailscale-serve`, `--host`, `--port`, `--base-dir`).                         |
| `iglo.code up`                         | Interactive setup for Tailscale access plus the background service (`--tailscale`, `--no-tailscale`, `--yes`).              |
| `iglo.code status`                     | Show how other devices can reach this host (`--json`).                                                                      |
| `iglo.code pair`                       | Generate a one-time pairing URL and QR code (Tailscale HTTPS by default; `--no-tailscale` for loopback, `--scope <scope>`). |

## Background service and updates

| Command                      | Description                                                                                                                                         |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iglo.code service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `iglo.code update [version]` | Update `iglo.code` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                             |
| `iglo.code install`          | Install this version as the `iglo.code` command. To install the background service, run `iglo.code service install`.                                |
| `iglo.code uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.iglo.code/userdata` and `service.env`).                                 |
| `iglo.code import`           | One-time import of an installed upstream home into a clean iglo.code home. See [Migrate from the original app](./migrate-from-t3-code.md).          |

## Threads, projects, and workflows

| Command              | Description                                                                                                                                                                                                                                                                                                                               |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iglo.code thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `settle`, `unsettle`, `list`; supports `--wait`, `--json`, `--worktree`, `--local`, `--provider`, `--model`, `--option`). See [Scripts on the host](./outside-agents.md#scripts-on-the-host).                                                                           |
| `iglo.code project`  | Manage projects on the host (`add`, `remove`, `rename`).                                                                                                                                                                                                                                                                                  |
| `iglo.code provider` | Check, install, update, remove, and sign in providers (`list`, `status`, `check`, `install`, `update`, `remove`, `enable`, `disable`, `login`, `logout`, `fleet`, `sync`; supports `--environment`, `--json`). See [Set up providers from an agent or the command line](./install.md#set-up-providers-from-an-agent-or-the-command-line). |
| `iglo.code workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                                                                                                                                    |

## Environments, auth, themes, and policy

| Command                 | Description                                                                                                                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `iglo.code environment` | Name this environment on every device (`name "Big Box"`, `--reset`), or link and manage peer environments (`link`, `list`, `unlink`). See [Link another environment](./remote-access.md#link-another-environment). |
| `iglo.code auth`        | Manage pairing codes and sessions (`pairing create/list/revoke`, `session issue/list/revoke`).                                                                                                                     |
| `iglo.code theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                                                |
| `iglo.code policy`      | Validate, inspect, sign, and generate MDM templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`, `sign`).                                                                |

## Diagnostics and maintenance

| Command                        | Description                                                                                                    |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `iglo.code doctor`             | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read.     |
| `iglo.code mcp url`            | Print the running server’s MCP endpoint. Use `--json` for scripts.                                             |
| `iglo.code browser open <url>` | Open a page in the current thread’s browser from the integrated terminal, with the host browser as a fallback. |
| `iglo.code browser setup`      | [Set up Ardia](remote-access.md#browser-host-setup) for the built-in browser.                                  |
| `iglo.code trace summary`      | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                                 |
| `iglo.code triage`             | Launch Claude Code, Codex, or Antigravity in your terminal with the iglo.code triage playbook.                 |
| `iglo.code feedback`           | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`).     |
