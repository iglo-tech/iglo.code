---
slug: index
---

# <img src="../../assets/iglo/mark.svg" width="32" height="32" align="absmiddle" alt=""> iglo.code user guide

1. [Install iglo.code](./install.md) on the computer with your code. Sign in to one [coding agent](./install.md#providers) with your own subscription or API key.
2. Open a folder and choose [New thread](./thread-sidebar.md#start-a-thread). For parallel work in a Git repo, choose **New worktree** to give each thread its own branch and files.
3. Check the [permission mode](./permission-modes.md) before sending your request.

To work from a [phone or another computer](./remote-access.md), run `iglo.code up` on the host to publish the web app on your Tailscale network, and keep that computer awake. Each computer running your agents is an **environment**; browsers are remote controls connected to one or more of them. Your code and prompts go directly from the host to your provider.

Your primary server saves preferences such as appearance and default machines across browsers. Each server manages its own providers, thread rules, worktree cleanup and scheduled tasks.

## Documentation index

### Getting started

- [Install, sign in and import conversations](./install.md)
- [Migrate from T3 Code](./migrate-from-t3-code.md)
- [FAQ and licenses](./faq.md)

### Everyday workflow

- [Start, move, group or snooze threads](./thread-sidebar.md)
- [Messages, attachments, activity log and rewind](./composer.md)
- [Permission modes](./permission-modes.md)
- [Git, diffs, pull requests and issues](./source-control.md)
- [Subagents and delegation](./subagents.md)
- [Bots](./bots.md)
- [Terminal](./terminal.md)

### Workspace tools & media

- [Browser, profiles and recordings](./browser.md)
- [Devices](./devices.md)
- [Private Linux desktops](./linux-desktops.md)
- [Visual replies and MCP apps](./html-renders.md)
- [Voice input](./voice-input.md)
- [Prompt links](./prompt-links.md)

### Projects, automation & customization

- [Project settings, cleanup and scheduled tasks](./project-settings.md)
- [Project configuration (`iglo.code.json`) and actions](./iglo-code-json.md)
- [Projects with several repositories](./multi-repo-projects.md)
- [Workflows](./workflows.md)
- [Text generation models](./text-generation.md)
- [MCP servers and skills](./tools.md)
- [Memory](./memory.md)
- [Appearance and themes](./appearance.md)
- [Shortcuts and keyboard focus](./keybindings.md)

### Providers

- [Codex](./providers-codex.md)
- [Claude](./providers-claude.md)
- [Grok Build](./providers-grok.md)
- [Antigravity](./providers-antigravity.md)
- [OpenCode](./providers-opencode.md)
- [Kiro](./providers-kiro.md)
- [Pi](./providers-pi.md)
- [Muse Code](./providers-muse.md)
- [fx](./providers-fx.md)
- [GitHub Copilot](./providers-copilot.md)
- [ACP providers](./providers-acp.md)

### Remote access & integrations

- [Remote access, linked machines and moving threads](./remote-access.md)
- [Fleet](./fleet.md)
- [Connect outside agents over MCP](./outside-agents.md)
- [Secrets and headless 1Password](./secrets.md)

### Operations, monitoring & admin

- [Running iglo.code in the background](./background-service.md)
- [Updates and V1 recovery](./updating.md)
- [Usage, pricing and limits](./usage.md)
- [Diagnostics, power and issue triage](./diagnostics.md)
- [CLI reference (`iglo.code`)](./cli.md)
- [Usage data, agent feedback and diagnostics export](./telemetry.md)
- [Managed policy](./managed-policy.md)
