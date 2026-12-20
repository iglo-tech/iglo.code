# <img src="assets/iglo/mark.svg" width="36" height="36" align="center" alt=""> iglo.code

**Run coding agents on your own machines. Review their work from any browser.**

[Quick start](#quick-start) · [Compare with T3 Code](#how-it-compares-with-t3-code) · [User guide](./docs/user/README.md) · [Latest release](https://github.com/iglo-tech/iglo.code/releases/latest)

Start a fix with **Claude Code** on your laptop, hand the review to **Codex**, then check the diff on your phone. You host the web app and use your existing subscriptions or API keys.

![iglo.code showing six linked machines in Fleet, two active threads, two scheduled tasks and a deployment awaiting approval](./.github/readme/fleet.webp)

_In this sample workspace, [Fleet](./docs/user/fleet.md) flags a runner with a 92% full disk. The sidebar shows which project needs your approval._

## Quick start

Install on the machine where your code lives. The installer supports **Apple Silicon Macs** and **Linux x64** and includes Bun. On Intel Macs and Linux arm64, [build from source](./docs/user/install.md#run-from-source).

```sh
curl -fsSL https://raw.githubusercontent.com/iglo-tech/iglo.code/main/scripts/install.sh | sh
```

Follow any `PATH` instructions from the installer.

> **Moving from T3 Code?** To [bring your projects, threads and settings](./docs/user/migrate-from-t3-code.md), stop T3 Code and run `iglo.code import` before your first launch.

### Choose where to open the app

- 💻 **On this computer** — Run `iglo.code` to open the web app.
- 📱 **On your phone** — [Set up Tailscale](./docs/user/remote-access.md#tailscale-https) on both devices. Run `iglo.code up` on the computer, enable Tailscale Serve and open its HTTPS address on your phone. If asked to pair, run `iglo.code pair` on the computer and scan the QR code. Keep the computer awake.

On the [Welcome page](./docs/user/welcome-page.md), [set up an agent](./docs/user/install.md#providers) and sign in. Open a project, choose **New thread** and try _“Find the tests for this project and run them.”_

Other agents include [OpenCode](./docs/user/providers-opencode.md), [Grok Build](./docs/user/providers-grok.md), [Antigravity](./docs/user/providers-antigravity.md), [Kiro](./docs/user/providers-kiro.md), [Pi](./docs/user/providers-pi.md), [Muse Code](./docs/user/providers-muse.md), [fx](./docs/user/providers-fx.md) and [ACP agents](./docs/user/providers-acp.md).

## What you can do

| Goal                    | How                                                                                                                                                                         |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 🌿 **Work in parallel** | Use a separate [Git worktree](./docs/user/thread-sidebar.md) for each task so agents can edit the same repo independently.                                                  |
| 🔍 **Review a fix**     | Send the agent [inline comments](./docs/user/diffs.md#inline-review-comments) or mark up a page in the [Ardia browser panel](./docs/user/browser.md).                       |
| 💻 **Switch machines**  | [Move an idle thread](./docs/user/remote-access.md#continue-a-thread-on-another-machine) to a linked server with its conversation and uncommitted changes.                  |
| 🤖 **Route requests**   | Ask a [bot](./docs/user/bots.md) to start a thread for each bug report in the project it belongs to.                                                                        |
| 🗓️ **Automate checks**  | [Schedule](./docs/user/thread-sidebar.md#see-scheduled-tasks) a morning test run or use a [workflow](./docs/user/workflows.md) that waits for your approval before release. |

## How it compares with T3 Code

iglo.code is an independent fork of [T3 Code](https://github.com/pingdotgg/t3code). Here are the same six sample projects in each project picker.

|                                         iglo.code · [Project rail](./docs/user/thread-sidebar.md#switch-projects)                                         | T3 Code · [Project menu](https://github.com/pingdotgg/t3code/blob/9a06b37f31360d5f5ffb624bf655d89ee2680e1d/apps/web/src/components/sidebar/SidebarProjectScopeMenu.tsx) |
| :-------------------------------------------------------------------------------------------------------------------------------------------------------: | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------: |
| <img src="./.github/readme/project-rail.webp" alt="Project icons beside threads, with blue dots for running work and a red approval count" width="207" /> |                  <img src="./.github/readme/t3-project-menu.webp" alt="Open project menu with a search field and the same six projects" width="288" />                  |
|                                           Click an icon to switch. **Shift-click** to follow several projects.                                            |                                                           Open the menu to search or select projects by name.                                                           |

| Feature                                                                | iglo.code                                                                     | T3 Code                                |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------- |
| Interface                                                              | Self-hosted [installable web app](./docs/user/install.md#install-the-web-app) | Desktop, web, iOS and Android          |
| Remote access                                                          | Tailscale HTTPS                                                               | Hosted relay, LAN or Tailscale         |
| [Machine links](./docs/user/remote-access.md#link-another-environment) | Two-way with full access by default                                           | One-way by default, optional link back |
| After a usage limit                                                    | Auto-resume by default when the reset time is known                           | Auto-resume is opt-in                  |

You can run both side by side. iglo.code uses its own command, `~/.iglo.code` directory and port `4773`.

[FAQ](./docs/user/faq.md) · [Updates](./docs/user/updating.md) · [Development](./docs/operations/00_development.md) · [MIT license](./LICENSE) · [Trademarks](./TRADEMARK.md)

Thanks to the T3 Code team and contributors. This fork is unaffiliated with T3 Tools, Inc.
