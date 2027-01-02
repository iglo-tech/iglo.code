# Architecture

Run work on the environment that owns it. Web clients control it over authenticated RPC, and
`packages/client-runtime` owns connections and shared domain state. Never redirect a settings write
to another host. **All environments** edits currently connected hosts once. Project overrides belong
to their server.

## Client preferences and fleet settings

- The browser reads preferences through the primary server. An older browser profile can seed
  missing preferences once and must never overwrite a later choice.
- Enrolled servers confirm synchronized writes with the independent
  [fleet service](../../infra/fleet-settings/README.md) before publishing them. A host can still
  tighten access when the service is unreachable. The stricter policy wins on reconnection.
- The server owns the allowlist. Keep paths, access policy and account metadata bound to the
  authenticated host. Provider credentials and executable configuration stay local. Keep managed
  locks outside the shared state so one server cannot impose its policy on the others.

## Durable intent and side effects

- Acknowledgement means [intent committed](../../apps/server/src/orchestration-v2/EventSink.ts).
  Commit commands, events, projections, receipts and outbox together. Notify after commit.
  Running provider progress is the exception. [The buffer](../../apps/server/src/orchestration-v2/ProgressBuffer.ts)
  publishes before saving. A crash can lose active text and tool updates since the last successful
  save. The normal window is 10 seconds. Storage failures can extend it.
  Read progress through [ProjectionStore](../../apps/server/src/orchestration-v2/ProjectionStore.ts).
  Direct SQL can miss pending updates and the event table omits them even after a save.
  Keep I/O outside decisions except short local checks needed to accept a command.
- [Workers](../../apps/server/src/orchestration-v2/EffectWorker.ts) preserve per-thread ordering
  across lanes. A hung provider must not block Stop or cleanup. Retire lost-process effects on restart.
- The bounded log cannot rebuild projections. Preserve them and keep old events decodable across upgrades.
  [Step retention](../../apps/server/src/orchestration-v2/StepRetention.ts) can remove steps and
  execution nodes silently. Persist lasting output in messages, attachments or `inline_work_output`.

## Turn completion and checkpoints

Provider duration and activity end with the provider turn. Until its checkpoint commits,
readers show capture pending and commands wait behind it. Keep checkpoints off the user's branch.
Reject unsupported conversation rollback before touching files. Only the server decides settlement.

## Blocking native calls

Isolate potentially blocking native calls in workers or children with deadlines.
