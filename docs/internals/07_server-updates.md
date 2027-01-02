# Server updates

The [launcher](../../apps/server/src/serviceLauncher.ts) alone writes durable service state.
Preflight exact staged versions against the running launcher's advertised behavior. A unit file or
protocol version cannot tell you whether migration progress extends its trial deadline. Keep local
`iglo.code update --yes` available outside iglo.code without that deadline.

- On macOS and Linux the launcher and server run at one fixed path. Updates check the staged launcher
  before re-executing it with the pending journal. Deferred installs leave that path and the running
  release's assets alone until restart. Older launchers may replace only the child.
- A local update must never be refused for its deadline. An agent shell that sets no thread id can still
  be mistaken for a remote one, so the message says to use a terminal outside iglo.code.
- Releases are GitHub Release archives from `iglo-tech/iglo.code` ([release](../operations/03_release.md)).
  Stage exact versions so restarts never depend on a moving tag, and never fall back to upstream or npm.

## Commit and rollback

- Persist pending intent before shutdown. Require space for a SQLite snapshot. A live clone needs
  WAL protection and validation against the stopped database. Fall back to an offline copy.
  Never overwrite a published snapshot on retry. Attachments are outside rollback.
- Report prepared only after migrations, dependency acquisition and binding. Gate work until
  durable launcher commit. An accepted RPC is pending. Match the update ID on reconnect.
- Stop failed trials before restoring. Never overwrite a file another reader holds.
  Restore under SQLite's exclusive lock or replace via a new file when readers remain.
  Retry disk exhaustion inside the launcher to avoid exhausting service restart limits.
  Retain the snapshot across restarts until the outcome is recorded.

## Interrupted work

Retire lost-process effects before admitting work. Continue from the durable outbox only after
activation. Bound consecutive crash recoveries. Never auto-resume archived, settled, snoozed,
user-stopped turns or those awaiting approval, a question response or a secret. A settled captain
still works, so its turns do resume.
