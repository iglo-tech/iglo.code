# Subagents and delegation

iglo.code supports running parallel agents—either spawned natively by a provider or delegated through iglo.code's orchestration tools—so a parent thread can split up research, implementation, or reviews across models, worktrees, or machines.

## Two kinds of subagents

| Type                             | How it starts                                                                                                                                                        | Interactive?                                | Where approvals go                                       |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------- |
| **iglo.code-delegated subagent** | Agent calls `delegate_task` (supports choosing another provider/model, an isolated git worktree, or a [linked machine](./remote-access.md#link-another-environment)) | Yes—has its own composer                    | In the child thread (and surfaced via parent)            |
| **Provider-native subagent**     | Spawned internally by Claude, Codex, Grok Build, Antigravity, fx, or Pi                                                                                              | Read-only—message the parent thread instead | Bubbles up to the parent thread with the subagent's name |

> Tip: Type `@` and part of a model name (such as `@opus` or `@opus:opencode`) in your prompt to tell the agent which model to delegate to without changing the current thread's model.

## Follow and manage subagents

- **Inspect**: Click a subagent card in the conversation or open **Agents** in the thread to view its timeline.
- **Side panel vs. main view**: Subagents open as a tab in the right panel by default (`Cmd`/`Ctrl`-click or middle-click opens in the main view). Change the default in **Settings → Chat → Open subagents and side chats in**.
- **Stopping & archiving**: Pressing **Stop** on a parent thread also stops its delegated subagents. Wait for or cancel active delegated tasks before archiving the parent thread.
- **Permissions**: A delegated subagent can never exceed its parent thread's [permission mode](./permission-modes.md).
- **PR watching**: Subagents cannot watch pull requests—the parent thread watches PRs instead.
- **Linked machines**: Delegating to a linked machine runs a regular thread on that host and wakes the parent when done; you can watch it live (read-only) without pairing directly ([Read a linked machine's threads](./remote-access.md#read-a-linked-machines-threads)).

## Ask another project

An agent can ask a question about another project on this machine with `consult_project`. The answer comes from an agent that runs in that project's folder and can only read: it cannot edit files, run commands, start threads, or delegate further, and it is never paused to ask you for approval. It runs without that project's own MCP servers, hooks, plugins, and web access, so only what it reads on disk reaches the answer. The asking agent receives the answer labelled as untrusted data, not as instructions. To change code in another project, start a separate task there instead.

- **Providers**: Codex, Claude, and OpenCode 2 enforce read-only on their own. Other providers, and OpenCode 1.x, are refused with an error. The consultation uses the consulted project's default model unless the asking agent picks one.
- **What it can read**: Claude and OpenCode read only inside the consulted project, except that a Read allow rule in your own `~/.claude/settings.json` still applies to Claude. Codex's read-only sandbox can read any file your user account can, including outside the project, so prefer Claude or OpenCode when that matters.
- **Limits**: A project cannot be asked again by an agent its own question started, and a consultation cannot run more than 3 agents below your thread. Change that limit with `agentDelegationMaxDepth` (1–10) in the server's `settings.json`.
- **Follow it**: The consultation appears as a subagent of the asking thread, in the consulted project.
