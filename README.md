# <img src="assets/iglo/mark.svg" width="36" height="36" align="center" alt=""> iglo.code

A self-hosted [T3 Code](https://github.com/pingdotgg/t3code) fork for running coding agents across your own machines.

[Install](#install) · [Migrate](./docs/user/migrate-from-t3-code.md) · [Screenshots](#screenshots) · [User guide](./docs/user/README.md) · [Latest release](https://github.com/iglo-tech/iglo.code/releases/latest)

## What changes in the fork

| Feature                                                                                | iglo.code                                                                                                                                    | T3 Code                                          |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| 🌐 **[Access](./docs/user/install.md#install-the-web-app)**                            | Self-hosted web app only                                                                                                                     | Web (including hosted), desktop, iOS and Android |
| [Connections](./docs/user/remote-access.md#tailscale-https)                            | Localhost or Tailscale HTTPS. Your untagged devices can skip pairing on Linux hosts.                                                         | Also LAN, SSH and hosted relay                   |
| [Machine links](./docs/user/remote-access.md#link-another-environment)                 | **Full access both ways** with daily renewal. Link only trusted machines.                                                                    | One-way by default, 30-day idle expiry           |
| [Linked hosts](./docs/user/remote-access.md#your-tailscale-devices)                    | Join one machine to reach every accessible host in the chain                                                                                 | Links don’t chain                                |
| [Fleet](./docs/user/fleet.md)                                                          | Machine health, broken links and 30 days of resource history                                                                                 | Load warnings in the sidebar                     |
| [Host picker](./docs/user/remote-access.md#choose-a-projects-default-machine)          | Choose a default per project. [Move idle threads](./docs/user/remote-access.md#continue-a-thread-on-another-machine) from the model toolbar. | Manual selection or auto balance                 |
| [Preferences](./infra/fleet-settings/README.md)                                        | Shared across browsers, with optional settings and shortcut sync across servers                                                              | Per device                                       |
| [Install](./docs/user/install.md#command-line)                                         | Standalone `iglo.code` for macOS and Linux, with [one-time import](./docs/user/migrate-from-t3-code.md)                                      | Also Windows and npm                             |
| 📌 **[Project rail](./docs/user/thread-sidebar.md#switch-projects)**                   | Icons show activity. Shift-click to combine views. Quiet projects hide after a week.                                                         | Project filter menu                              |
| [Needs you](./docs/user/thread-sidebar.md#switch-projects)                             | One inbox for approvals, questions, failures and limits across projects                                                                      | Per-thread status                                |
| [Sidebar jobs](./docs/user/thread-sidebar.md#see-scheduled-tasks)                      | Upcoming jobs and active workflows for the selected projects                                                                                 | Settings and Workflows page                      |
| [Move to project](./docs/user/thread-sidebar.md#move-a-thread-between-projects)        | Pick a destination in the thread menu, with undo. Schedules follow.                                                                          | Opens a dialog                                   |
| Thread details                                                                         | GitHub and Codespaces links                                                                                                                  | Editor picker                                    |
| 🤖 **[Providers](./docs/user/install.md#see-providers-across-linked-environments)**    | Full-access agents can check versions and run vendor installers across hosts                                                                 | Set up providers per host                        |
| [Bots](./docs/user/bots.md)                                                            | Give a bot a standing role, like routing bugs to the right project and host                                                                  | No bot mode                                      |
| [Memory](./docs/user/memory.md)                                                        | Search project notes in `.agent/` with iglo.memory (requires an OpenRouter key)                                                              | No shared memory index                           |
| [Browser](./docs/user/browser.md#agent-browser-access)                                 | Ardia shares saved logins with agents, including scheduled runs                                                                              | Headless Chromium on the server                  |
| [Photos](./docs/user/composer.md#attach-files)                                         | Keep the original with metadata alongside a resized or converted preview                                                                     | Sends the processed image                        |
| 💬 **[Follow-ups](./docs/user/composer.md#send-while-the-agent-is-working)**           | Queue for the next turn by default                                                                                                           | Steer the active turn by default                 |
| [After Stop](./docs/user/composer.md#queued-messages)                                  | Agent and [scheduled](./docs/user/project-settings.md#recurring-automations) messages wait for you to release the queue                      | Agent messages can run                           |
| [Long threads](./docs/user/providers-claude.md#compact-long-conversations)             | At 78% context, compact idle threads or carry a summary into the next session                                                                | Compaction varies by provider                    |
| [Schedules](./docs/user/project-settings.md#scheduled-tasks)                           | Move tasks between hosts. Changing a task’s model also updates its thread.                                                                   | Fixed host, model locked to thread               |
| 📊 **[Usage](./docs/user/usage.md)**                                                   | Full page with Mistral Vibe, Codex limits during turns and stale quota warnings                                                              | Usage dialog                                     |
| [Thread usage](./docs/user/usage.md#measure-usage-per-thread)                          | Ask agents to compare token counts and context growth across threads                                                                         | No per-thread usage tool                         |
| [Usage access](./docs/user/usage.md#understand-your-usage)                             | Reads local usage by default. Opt out per provider.                                                                                          | Asks first                                       |
| [Usage limits](./docs/user/thread-sidebar.md#inspect-agent-work)                       | Auto-resume at the reported reset time                                                                                                       | Opt-in                                           |
| 🌱 **[Git defaults](./docs/user/project-settings.md#keep-the-default-branch-current)** | Separate worktrees and auto-pull by default                                                                                                  | Local checkout, auto-pull off                    |
| [Worktree cleanup](./docs/user/project-settings.md#storage-cleanup)                    | Default 2 days idle or 1 day settled. Saves edits and untracked files first.                                                                 | Off by default                                   |
| [Idle commands](./docs/user/thread-sidebar.md#settle-finished-work)                    | Unattended commands stop after an hour of chat inactivity. Restart from chat.                                                                | No idle timeout                                  |
| [On by default](./docs/user/workflows.md)                                              | [Thread groups](./docs/user/thread-sidebar.md#thread-groups-beta), workflows and review guides                                               | Opt-in                                           |

## Screenshots

**The same six projects** in the iglo.code rail and the [T3 Code menu](https://github.com/pingdotgg/t3code/blob/9a06b37f31360d5f5ffb624bf655d89ee2680e1d/apps/web/src/components/sidebar/SidebarProjectScopeMenu.tsx). Blue dots mark running work. Red counts show where you’re needed.

<p>
  <img src="./.github/readme/project-rail.webp" alt="iglo.code project rail with two running projects and one approval request" width="207" />
  <img src="./.github/readme/t3-project-menu.webp" alt="T3 Code project menu showing the same six sample projects" width="288" />
</p>

**Fleet** in a sample workspace. The runner’s disk is 92% full and Deploy needs approval.

![Fleet showing six linked machines beside active threads, an approval request and two scheduled checks](./.github/readme/fleet.webp)

## Install

The installer bundles Bun for **Apple Silicon Macs and Linux x64**. On Intel Macs and Linux arm64, [build from source](./docs/user/install.md#run-from-source).

```sh
curl -fsSL https://raw.githubusercontent.com/iglo-tech/iglo.code/main/scripts/install.sh | sh
```

**[Importing your history?](./docs/user/migrate-from-t3-code.md)** Stop T3 Code and run `iglo.code import` before first launch. Both can run side by side. iglo.code uses `~/.iglo.code` and port `4773`.

Run `iglo.code` and [sign in to your provider](./docs/user/install.md#providers). For [remote access](./docs/user/remote-access.md#tailscale-https), run `iglo.code up`, enable Tailscale HTTPS and open the URL on your phone. Use `iglo.code pair` if prompted.

[Updates](./docs/user/updating.md) · [FAQ](./docs/user/faq.md) · [Development](./docs/operations/00_development.md) · [MIT license](./LICENSE) · [Trademarks](./TRADEMARK.md)

Thanks to the T3 Code team and contributors. This fork is unaffiliated with T3 Tools, Inc.
