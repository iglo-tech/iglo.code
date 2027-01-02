# Stuck work

Checked on 2027-01-02. The code starts in `orchestration-v2/stuckWork.ts` (limits, shared rules), `ProviderSessionManager.ts` (silence), `RestartContinuation.ts` (the one retry) and `bots/StuckWork.ts` (cards).

## Silence

- Silence is measured per turn on provider events, including streamed text that is never stored. Stored turn items alone overstate it.
- An open command, MCP call, subagent, background task or request explains silence. An open file edit or search does not: those take seconds, and a provider can freeze after it opened one.
- An item can be open while the model still writes its input. Adapters that know this set `inputStreaming` on `turn_item.updated`, and such an item explains nothing. ACP's `pending` is not that signal, since some agents never report a tool as running.
- The limit should stop fewer than 1 in 500 healthy turns. Measure it again before lowering it, and check a provider that reports no text while it thinks.
- Stored items also miss what `StepRetention.ts` deleted: a delegated thread loses its completed commands and tool calls after two idle days. Measure such threads from the provider's own transcript.
- Whatever a provider does without events must show as an open item. Codex's own `sleep` lasts up to hours and says nothing until it ends, so the adapter reports it as a tool call.
- The start limit runs from handing the prompt to the provider. Opening a session first can take longer and is healthy, so an adapter that opens it inside `startTurn` must report a `startupPhase` until it is open.
- An adapter with a hang detector of its own must report `provider_stalled`, or its turn fails without the one retry.
- Time the host slept does not count.

## One retry, one card

- `stallRetryOfRunId` on the new run is the only record of the retry. It is copied to a run that continues after a restart, so a restart never grants a second one.
- A card is keyed by the failed run. Fleet returns the existing card for that key in any status, so a dismissed or answered card never comes back.
- A failed workspace setup never reached a provider. Only `prepared-run.retry` on the same run moves it on, so its card key also carries the time of the failure and the card offers no model.
- A Stop or a cancelled task on the failed run ends the incident: whoever stopped it gave up on it.
- Any newer run in the thread ends the incident and closes its card. Answering a card for work that moved on does nothing.
- On a card about the thread's latest run, `dismissed` means the owner gave up, and the server then settles the thread. So the server must not dismiss a card for anything temporary, such as a snooze. Automatic settling waits for the owner.
- A parent that reads a stuck task has not read its result. Acknowledging it then would swallow the result after a retry.
- Limit recovery never resumes a thread whose provider is turned off, yet keeps it armed. Check the provider before a card promises that work continues by itself. With auto-resume, recovery may also snooze the thread until the reset. That is not the owner asking to wait; a snooze without auto-resume is.
- A linked machine posts the card itself, because only it can retry. The parent machine posts only "No answer from …".

## Testing with a real hang

Start an isolated server with `IGLO_CODE_TEST_STUCK_WORK_SPEEDUP=20`, then send SIGSTOP to the provider process below it. Freeze only agent processes: the bot router is a separate `claude -p`.
