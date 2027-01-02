# Token usage per turn

Checked on 2027-01-02 against raw Claude, Codex and Antigravity logs.

## Which field to sum

- `turnTokenUsage` on a provider turn is the turn's total over all its model requests. `inputTokens` includes cache reads and writes, so subtract both to get uncached input (`recordedTurnTotals`).
- `tokenUsage` is the context size after the newest model request. Never sum it. Antigravity, and other ACP agents that report context per session, leave it empty and fill `endContextUsage`. An empty `tokenUsage` does not mean the turn has no usage.
- Codex subagents have provider turns of their own (without a run attempt), and the parent's total excludes them. Claude's native subagents have none: their tokens, and those of compaction, are in the parent turn's `turnTokenUsage.otherUsage`, without a cache split. Antigravity's run in a session of their own that nothing records: the parent turn only says `hasSubagents`.
- A turn cancelled by a server restart has no `turnTokenUsage`, although it can have spent millions of tokens.

## Comparing with provider logs

- A provider thread can move to a new native session. Its `nativeThreadRef` names only the newest one, so find a turn's log through `nativeThreadId` on its run attempt.
- Antigravity logs each model request in `steps.metadata` of `conversations/<session>.db`. The adapter reads it when a turn ends without complete usage from ACP. Up to v1.12.1 many background turns recorded nothing. Up to v1.16.0 most failed and stopped turns recorded nothing either.

## Cost of a bot task

`bun apps/server/scripts/bot-task-usage.ts --help` defines a task, its time and its gaps. Pass one `--db` per linked environment.
