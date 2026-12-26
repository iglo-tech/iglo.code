# <img src="../../assets/iglo/mark.svg" width="32" height="32" align="absmiddle" alt=""> iglo.code User Guide

Welcome to iglo.code. This guide explains how iglo.code works, what you need before starting, what to expect, and where to find documentation for every feature.

## How iglo.code works

iglo.code is a control plane for coding agents. It gives the coding agents already installed on your computer (or server) one fast, unified web interface that the same server hosts, reachable from the machine itself or from your other devices.

### Core concepts

- **Host (Environment) vs. Clients**: An iglo.code **server** runs on the machine that holds your code and provider CLIs (your laptop, desktop, workstation, or VPS). Browsers on that machine or your other devices are **clients** connected to one or more environments.
- **iglo.code is not a harness**: It drives the agent harnesses you already have—Claude Code, Codex, Grok Build, Google Antigravity, OpenCode, Kiro, Pi, Muse Code, fx, GitHub Copilot, or any [ACP](./providers-acp.md) agent. You can switch providers or models mid-thread and even let one agent delegate tasks to another.
- **Projects**: A project points to a folder on an environment (a single Git repo, a [multi-repo folder](./multi-repo-projects.md), or a plain folder). You can also start scratch threads [without a project](./thread-sidebar.md#start-without-a-project).
- **Threads & Worktrees**: Each task gets its own **thread**. Run a thread in the project's main checkout, or choose **New worktree** to give it an isolated Git branch and working directory so multiple agents can work in parallel without stepping on each other.
- **Permission modes**: Control per thread whether an agent asks before acting (**Supervised**), auto-approves file edits (**Auto-accept edits**), uses provider auto-review (**Auto**), or runs without prompts (**Full access**).

## Prerequisites and expectations

- **Bring your own subscription or API keys**: iglo.code is free and does not resell tokens. You need at least **one installed, authenticated provider** on the host machine before starting a thread (Codex via ChatGPT and Google Antigravity can install and sign in directly from iglo.code).
- **Code stays on your machine**: Your code and prompts go directly from your host machine to your chosen provider.
- **Your host must stay awake**: Your other devices are remote controls. If the host machine sleeps or shuts down, agents pause until it wakes. Use the [background service](./background-service.md) for always-on hosts.
- **Git is optional but unlocks the best features**: Branching, isolated worktrees, turn diffs, and one-click PRs require a Git repository (and a signed-in host CLI or token for PRs/issues).
- **No local-model focus**: iglo.code is designed for frontier coding agents (though OpenAI-compatible local endpoints like Ollama can be used for lightweight [text generation](./text-generation.md) like thread titles).
- **Settings across browsers** — Your primary server saves preferences such as appearance and default machines. Each server manages its own providers, thread rules, worktree cleanup and scheduled tasks.

## Quickstart

1. **Install iglo.code** on the machine where your agents will run ([Install iglo.code](./install.md)).
2. **Set up at least one agent** via the [Welcome page](./welcome-page.md) or **Settings → Providers** (for example, `claude auth login` or `codex login`).
3. **Open or clone a project** and start a thread ([Working with threads](./thread-sidebar.md)).
4. **Optional — connect your phone or another computer**: Run `iglo.code up` on the host to set up Tailscale access ([Remote access](./remote-access.md)).

---

## Documentation index

### Getting started

- [Install iglo.code](./install.md) — The `iglo.code` command, running from source, the installable web app, and provider setup.
- [Welcome page](./welcome-page.md) — First-run setup and importing existing Claude, Codex, and Pi sessions.
- [FAQ](./faq.md) — Common questions on pricing, subscriptions, privacy, limits, and troubleshooting.
- [Migrate from the original app](./migrate-from-t3-code.md) — Importing projects, threads, and settings from an installed upstream copy.
- [Threads from older versions](./thread-migration.md) — V1 → V2 database migration and recovery backups.

### Everyday workflow

- [Working with threads](./thread-sidebar.md) — Starting threads, scratch threads, pinning, settling, snoozing, archiving, and side chats.
- [Messages and context](./composer.md) — Composer formatting, attachments, queueing/steering, `@` threads/models, `#` PRs, `/goal`, stash, and rewind.
- [Permission modes](./permission-modes.md) — Supervised, Auto-accept edits, Auto, Full access, push-hook prompts, and provider differences.
- [Diffs and workspace files](./diffs.md) — Turn diffs, branch comparisons, commits view, file editor, and inline review comments.
- [Source control](./source-control.md) — GitHub, GitLab, Forgejo/Gitea, Bitbucket (Cloud and Data Center), Azure DevOps, GitCafe, Cursor Origin, Linear and Jira issues, PR review guides, stacks, and PR watching.
- [Activity log](./activity-log.md) — Inspecting tool calls, hiding work logs / Zen mode, and screen reader announcements.
- [Subagents and delegation](./subagents.md) — Parallel iglo.code-delegated and provider-native subagents.
- [Bots](./bots.md) — Long-lived threads that handle each message or start threads for it in any project.
- [Context in portable handoffs](./portable-handoffs.md) — How conversation context transfers across provider switches and forks.
- [Files in question answers](./question-attachments.md) — Attaching files and images when answering agent questions.
- [Terminal](./terminal.md) — Integrated host terminals, scrollback limits, custom shells, and fish config.

### Workspace tools & media

- [Built-in browser](./browser.md) — Preview tabs, profiles, viewports, element picker, annotations, recordings, and agent browser access.
- [Devices](./devices.md) — Live iOS Simulators, Android Emulators, physical Android devices, and SSH device hosts.
- [Private Linux desktops](./linux-desktops.md) — Test native apps and take over a running test through Tailscale.
- [Visual replies and MCP apps](./html-renders.md) — Inline HTML charts/diagrams/mockups and interactive MCP Apps.
- [Voice input](./voice-input.md) — Speech-to-text dictation and transcript cleanup.
- [Prompt links](./prompt-links.md) — Shareable prefilled draft links and thread links.

### Projects, automation & customization

- [Settings and project overrides](./project-settings.md) — Scope inheritance, pinning/archiving projects, worktree cleanup, scheduled tasks, and webhooks.
- [Project configuration (`iglo.code.json`) and actions](./iglo-code-json.md) — Checked-in repo config, setup/dev/settle scripts, and field reference.
- [Projects with several repositories](./multi-repo-projects.md) — Multi-repo folders, external folders, submodules, and custom worktree layouts.
- [Workflows](./workflows.md) — Durable multi-stage TypeScript workflows (Labs) with schedules, webhooks, and approvals.
- [Text generation models](./text-generation.md) — Fast/cheap API models for titles, commits, PR descriptions, and voice cleanup.
- [Memory](./memory.md) — Project notes agents search before asking, the OpenRouter key, and committing `.agent/`.
- [MCP servers and skills](./tools.md) — Adding MCP servers to agent sessions and hiding skills, in `settings.json`.
- [Appearance and themes](./appearance.md) — Built-in themes, custom palettes/CSS, background images, LaTeX math, and environment themes.
- [Keybindings](./keybindings.md) — Shortcuts, `keybindings.json` syntax, `when` conditions, and hardware keyboards.
- [Keyboard focus](./keyboard-focus.md) — Full keyboard workspace navigation (`F6`, sidebar, and settings).

### Providers

- [Codex](./providers-codex.md) — ChatGPT sign-in, CLI/shadow-home multi-account, image generation, async questions.
- [Claude](./providers-claude.md) — Multi-account `CLAUDE_CONFIG_DIR`, idle compaction, skills, MCP OAuth, Auto mode.
- [Grok Build](./providers-grok.md) — SDK sign-in, existing threads, MCP/plugins, and permissions.
- [Antigravity](./providers-antigravity.md) — Installing `agy`, Google/Vertex sign-in methods, skills, and quotas.
- [OpenCode](./providers-opencode.md) — OpenCode 1.x/2.x, local vs. external servers, compaction, and approvals.
- [Kiro](./providers-kiro.md) — Kiro CLI V3, custom agents, and permissions.
- [Pi](./providers-pi.md) — Pi setup, extensions, thinking/speed tiers, and folder trust.
- [Muse Code](./providers-muse.md) — Muse CLI, `META_API_KEY`, and limitations.
- [fx](./providers-fx.md) — fx backends, effort, skills, and permissions.
- [GitHub Copilot](./providers-copilot.md) — Copilot CLI sign-in, context window, permissions, and moving from ACP.
- [ACP providers](./providers-acp.md) — ACP Registry agents and local ACP commands.

### Remote access & integrations

- [Remote access](./remote-access.md) — Tailscale HTTPS pairing, multi-route failover, load balancing, and linked environments.
- [Outside agents](./outside-agents.md) — Connecting Claude Code, Codex, ChatGPT, or bots to iglo.code over MCP, plus `iglo.code thread` host scripting.
- [Secrets](./secrets.md) — 1Password CLI references and private in-thread agent secret cards.
- [1Password service account](./secrets-1password-service-account.md) — Headless 1Password setup with a service account token.
- [1Password Connect](./secrets-1password-connect.md) — Headless 1Password setup with a Connect server.

### Operations, monitoring & admin

- [Running iglo.code in the background](./background-service.md) — Background user service, `service.env`, Linux OOM protection, and `iglo.code doctor`.
- [Updating iglo.code](./updating.md) — Updating servers and providers, Stable/Nightly tracks, and restart continuation.
- [Usage and limits](./usage.md) — Token/cost tracking, custom model pricing, pooled subscription quotas, CLIProxyAPI hubs, and HTTP quota sources.
- [Maintenance, power, and diagnostics](./diagnostics.md) — Background activity profiles, keep awake, Diagnostics UI, and `iglo.code trace`.
- [CLI reference (`iglo.code`)](./cli.md) — Overview of `iglo.code` subcommands.
- [Product usage data and diagnostics](./telemetry.md) — Telemetry, agent feedback, and OTLP export.
- [Triage an issue](./triage.md) — Letting an agent investigate an iglo.code bug and draft an issue.
- [Managed policy](./managed-policy.md) — Machine-wide configuration via JSON and macOS profiles.
- [Open source licenses](./open-source-licenses.md) — Viewing third-party license notices in the app.
