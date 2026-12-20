# <img src="assets/iglo/mark.svg" width="36" height="36" align="center" alt=""> iglo.code

**A self-hosted [T3 Code](https://github.com/pingdotgg/t3code) fork for running coding agents across machines.**

[Install](#install) · [Migrate](./docs/user/migrate-from-t3-code.md) · [User guide](./docs/user/README.md) · [Latest release](https://github.com/iglo-tech/iglo.code/releases/latest)

Route bugs to a bot, share project memory and monitor every machine from one [web app](./docs/user/install.md#install-the-web-app).

![Fleet showing six linked machines beside active threads, an approval request and two scheduled checks](./.github/readme/fleet.webp)

_Sample workspace · Deploy needs approval and the runner’s disk is 92% full._

## 🖥️ What changes in the fork

|                                                                                                             | iglo.code                                                                                             | T3 Code                                       |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Access                                                                                                      | Self-hosted web app over localhost or [Tailscale HTTPS](./docs/user/remote-access.md#tailscale-https) | Web, desktop, iOS, Android and optional relay |
| [Machine links](./docs/user/remote-access.md#link-another-environment)                                      | **Connect** grants **full access both ways**. Only link machines you trust.                           | One-way by default, optional link back        |
| Joining from a phone                                                                                        | Joins reachable machines, even through multiple links                                                 | Links don’t chain                             |
| New Git threads                                                                                             | Separate worktrees and auto-pull by default                                                           | Local checkout, auto-pull off by default      |
| [Thread groups](./docs/user/thread-sidebar.md#thread-groups-beta) and [workflows](./docs/user/workflows.md) | On by default                                                                                         | Opt-in                                        |
| [Usage limits](./docs/user/thread-sidebar.md#inspect-agent-work)                                            | Resumes at the reported reset time                                                                    | Auto-resume is opt-in                         |

### One workspace across machines

- **[Fleet](./docs/user/fleet.md)** flags broken links, overheating and full disks. Explore 30 days of resource use.
- **[Set a default machine](./docs/user/remote-access.md#choose-a-projects-default-machine)** per project. [Switch hosts](./docs/user/remote-access.md#continue-a-thread-on-another-machine) beside the model to move an idle thread, unpushed commits and edits immediately.
- **Preferences** follow you across browsers. Optionally [sync settings and shortcuts across servers](./infra/fleet-settings/README.md). Logins stay local.
- **[Check provider versions](./docs/user/install.md#see-providers-across-linked-environments)** across hosts with `iglo.code provider fleet`. Full-access agents can run vendor installers.

## 📌 A sidebar for parallel work

|                                  iglo.code · [Project rail](./docs/user/thread-sidebar.md#switch-projects)                                  | T3 Code · [Project menu](https://github.com/pingdotgg/t3code/blob/9a06b37f31360d5f5ffb624bf655d89ee2680e1d/apps/web/src/components/sidebar/SidebarProjectScopeMenu.tsx) |
| :-----------------------------------------------------------------------------------------------------------------------------------------: | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------: |
| <img src="./.github/readme/project-rail.webp" alt="Project rail with two blue running indicators and one red approval badge" width="207" /> |                       <img src="./.github/readme/t3-project-menu.webp" alt="The same six sample projects in the open project menu" width="288" />                       |
|                                       Blue dots show activity. Red counts flag requests and failures.                                       |                                                                 Open the menu to find projects by name.                                                                 |

- **Shift-click** to follow several projects. **Needs you** collects approvals, questions, failures and limits across projects.
- **[Scheduled](./docs/user/thread-sidebar.md#see-scheduled-tasks)** lists upcoming jobs. **[Workflows](./docs/user/workflows.md)** shows each active run once.
- **[Move to project](./docs/user/thread-sidebar.md#move-a-thread-between-projects)** moves a thread and its schedules together, with undo. Files stay put.

## 🤖 Bots, memory and browser access

- **[Bots](./docs/user/bots.md)** keep their role across requests. A triage bot can route bugs to the right project and machine.
- **[iglo.memory](./docs/user/memory.md)** lets agents search project decisions saved as Markdown in `.agent/`. Opt in per repo with an OpenRouter key.
- **[Ardia](./docs/user/browser.md#agent-browser-access)** shares a signed-in browser profile with agents, including scheduled runs.
- **[Thread usage](./docs/user/usage.md#measure-usage-per-thread)** lets you ask “Which threads used the most tokens?” and compare context growth.

## ⏱️ What happens while you’re away

| When…                                                                                                             | By default, iglo.code…                                                                                           |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| A [thread](./docs/user/providers-claude.md#compact-long-conversations) reaches 78% of its reported context window | Compacts it when idle. If unsupported, the next turn starts a fresh session with a summary.                      |
| A [recurring check](./docs/user/project-settings.md#recurring-automations) is pending in a thread                 | Keeps one outstanding check. **Run now** stays separate.                                                         |
| An agent leaves a [dev server](./docs/user/thread-sidebar.md#settle-finished-work) running                        | Stops it after an hour of chat inactivity. Pinned threads are exempt. **Turn it back on** restarts it from chat. |
| A [worktree](./docs/user/project-settings.md#storage-cleanup) is inactive for two days or settled for one         | Saves edits and untracked files to a Git ref before cleanup. Ignored files are excluded.                         |

<details>
<summary><strong>More changes from upstream</strong></summary>

- Daily check-ins keep reachable machines linked. On Linux, [your own untagged Tailscale devices](./docs/user/remote-access.md#your-tailscale-devices) can skip pairing.
- Inactive projects leave the rail after a week and return on activity. Thread details link directly to GitHub and Codespaces.
- [Move a schedule](./docs/user/project-settings.md#scheduled-tasks) to another machine or change its model along with its thread.
- [Usage](./docs/user/usage.md) opens as a full page, includes Mistral Vibe and marks stale quota readings. Usage access starts enabled and can be disabled per provider.
- [Photo uploads](./docs/user/composer.md#attach-files) keep the original file, including metadata, when the preview is resized or converted. Remove the original to share just the preview.

</details>

## Install

The installer bundles Bun for **Apple Silicon Macs and Linux x64**. On Intel Macs and Linux arm64, [build from source](./docs/user/install.md#run-from-source).

```sh
curl -fsSL https://raw.githubusercontent.com/iglo-tech/iglo.code/main/scripts/install.sh | sh
```

**[Importing your history?](./docs/user/migrate-from-t3-code.md)** Stop T3 Code and run `iglo.code import` before first launch. Both can coexist. iglo.code uses `~/.iglo.code` and port `4773`.

- **Local** — Run `iglo.code` and [sign in to your provider](./docs/user/install.md#providers).
- **Remote** — Run `iglo.code up`, enable [Tailscale HTTPS](./docs/user/remote-access.md#tailscale-https) and open the URL on your phone. Use `iglo.code pair` if prompted.

[Updates](./docs/user/updating.md) · [FAQ](./docs/user/faq.md) · [Development](./docs/operations/00_development.md) · [MIT license](./LICENSE) · [Trademarks](./TRADEMARK.md)

Thanks to the T3 Code team and contributors. This fork is unaffiliated with T3 Tools, Inc.
