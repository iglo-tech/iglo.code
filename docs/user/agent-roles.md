# Agent roles

An agent role is a Markdown file that tells an agent who it is for a kind of work: what it does, where it may work, what it may do without asking, and how it closes a round. Bind a thread to a role and every session of that thread, on any provider, starts with your profile and that role. That includes a fresh session, a scheduled task's fresh context, and a session after compaction.

## Set up

1. Make a folder for your roles, such as `~/roles`, with one file per role: `~/roles/reviewer.md` for the role `reviewer`.
2. Optionally write a profile about yourself, such as `~/profile.md`. Every role-bound session gets it ahead of the role.
3. Open **Settings → Threads → Agent roles** and enter both paths. The rows show how many roles loaded and what is wrong with any file that did not.

Roles are per environment: each server reads its own folder.

## A role file

```markdown
---
name: reviewer
description: Reviews open pull requests in the web app and reports what blocks merging.
scope: [~/work/web-app, ~/work/site]
allowed: [comment on pull requests]
consults: [researcher]
schedule: 0 9 * * 1-5
registry: ./reviewer.registry.md
---

Review every open pull request that touches `apps/web`. Check behavior first, then tests.

## Closing a round

Write what you reviewed and what still blocks each pull request to the registry, then stop.
```

| Key           | Required | Meaning                                                                                                                                                                                                                           |
| ------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`        | Yes      | Lowercase letters, digits, and dashes. Must match the file name.                                                                                                                                                                  |
| `description` | Yes      | One line on when to route work to this role. Agents read it to pick a role.                                                                                                                                                       |
| `scope`       | Yes      | Where the role may work: a folder (absolute or `~/`; a project inside it counts), a project id, or `"*"` for anywhere. Quote the star: a bare `*` is not valid YAML. Project names are not matched, since they change and repeat. |
| `allowed`     | Yes      | Actions the role may take without asking. Use `[]` for none; then it asks before anything that leaves the machine or reaches other people.                                                                                        |
| `consults`    | No       | Roles it may ask read-only questions. A consulted agent delegates nothing further.                                                                                                                                                |
| `schedule`    | No       | A cron expression, for reference. iglo.code never schedules anything from it; create a [scheduled task](./thread-sidebar.md#see-scheduled-tasks) yourself.                                                                        |
| `registry`    | Yes      | The role's private notes file, relative to the role file. The agent reads it when a round starts and keeps it under 8 KB.                                                                                                         |

The body is required and must include the round-closing procedure under a heading with "round" and "closing" in it, such as `## Closing a round`. A role file is at most 16 KB, and the profile and role together must stay under 16 KB, since some providers carry them on every turn.

## A profile

```markdown
I work in TypeScript and prefer small pull requests. Ask before deleting anything.
Write in plain English and keep summaries under five lines.
```

## Bind a thread

- **New thread**: pick a role from the **Role** button in the thread header before sending the first message.
- **Existing thread**: use the same button to change or clear the role. The thread's next turn starts with a fresh context, so the old role's instructions are gone; idle compaction skips the thread until then. The change waits until the thread's current work finishes.
- **Agents**: `iglo-code_agent_roles` lists roles. `iglo-code_thread_launch`, `create_threads`, and `delegate_task` take `agentRole`; `iglo-code_thread_update` with `set_role` changes or clears it; `iglo-code_thread_list` filters by it.

iglo.code refuses a binding when the project is outside the role's `scope`, or when the role file does not load. A delegated subagent does not inherit its parent's role; give it one with `agentRole`.

A scheduled task that starts a new thread on each run cannot bind a role yet. Bind the role to a thread instead and schedule the task to continue in that thread or start a fresh session there: each run keeps the thread's role.

## What a role can and cannot do

The layers apply in order: your profile, the project's `AGENTS.md` (loaded by the agent's own harness), the role, then the task. A later layer only narrows what an earlier one allows. `allowed` never raises the thread's [permission mode](./permission-modes.md): a Supervised thread still asks.

## Provider notes

- **Claude and Pi** read the role when a session starts. After you edit a role file, the change reaches a running Claude or Pi thread with its next session; other providers pick it up on the next turn.
- **Pi** needs iglo.code's Pi extension. A Pi launch with extensions turned off gets no role.
- **Muse Code** receives the role with every turn, which uses more context than other providers.
- If a bound role stops loading, for example because the file was deleted or became invalid, the thread's next turn fails with the reason instead of running without its role.
