# Performance regression checks

Upstream's benchmark runners (`scripts/metrics`) are removed here because they need Node and Playwright.
Compare matched workloads of both checkouts on one machine, under [Bun](bun-runtime.md).

## Wire and payload budgets

Capture both checkouts for stream, schema, sync or subscription changes. Budgets are enforced in
[transferBudgetV2.integration.test.ts](../../apps/server/benchmarks/transferBudgetV2.integration.test.ts).
Its opt-in objects are typed `Required` against contracts, so new client opt-ins must be tested.

- Bound bytes and rows before decoding. Represent skipped history as gaps only for clients
  that render them. Never detach visible fork ancestry. A page can start mid-run without a prompt.
- Keep raw command, tool and file-change bodies off snapshots. Stream command output through
  [CommandOutputHub](../../apps/server/src/orchestration-v2/CommandOutputHub.ts) before ingestion
  and only to expanded rows. Per-chunk events stall every thread.
- Seek indexes for cursors and recovery. Write and rotate trace and provider logs asynchronously and
  in order, because synchronous appends stall the event loop on slow disks.
  Coalesce background work per thread and ignore output deltas.
