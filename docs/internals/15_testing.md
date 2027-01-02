# Testing

## What to test

**Prove every fix.** Record a repro, temporary test, trace or captures in
the PR's Verification section. Delete temporary tests before committing unless they qualify below.
A narrow fix can ship with zero new tests.

**Keep a test or table row only when both apply:**

1. It catches a realistic regression missed by types, schemas, lint and existing tests.
2. Ordinary users would hit it and we'd interrupt other work to fix it, or it protects security,
   permissions, secrets, data integrity, migrations, run completion, protocol correctness, git/worktree safety
   or a documented performance budget.

**Backend changes** to orchestration, persistence, auth, git/worktree safety, or provider protocol
main flows ship with focused tests.

Extend an existing case or table at the lowest layer that fails on `main`. One representative
caller covers a shared fix. A single bug rarely warrants a new file.

- **Proof alone** covers cosmetic changes, copy, ordering, thresholds, focus and scroll-hide.
  Skip trivial guards, dev/CI scripts, smoke tests, mock or callback wiring, static prop checks,
  exotic encodings, harmless symlink swaps or races and rows repeating the same branch.
- **Browser tests** must also require a real browser, such as a worker or critical hook integration.
  Each file pays a startup cost. Test pure logic nearby in `*.logic.test.ts`.
- **Watch what tests load.** A syntax highlighter or diff worker can slow down every file that imports it.
  In `vi.mock`, stub the exports you need without importing the heavy module.
- **Reviewers** asking for a test must name the realistic future regression and why existing checks
  miss it. Never request tests for exotic edges, cosmetic/focus/threshold tweaks, or optional review
  nits. Authors may decline optional coverage requests.
  Flag low-value additions with a concrete fix (delete, fold, deduplicate or move down a layer).

## Server test layout

Under [apps/server](../../apps/server), match the source filename and case for colocated unit and
boundary tests. Use PascalCase for shared fixtures and suites.

- Keep multi-step specs and `[#NNNN]` regressions together in `stories/<Domain>.story.ts`.
- Keep provider transcripts in `testkit/fixtures/` and suites in `replays/<Provider>.replay.test.ts`.
  [Testkit](../../apps/server/testkit) contains reusable infrastructure only. Never put tests there.
- [Wire and SQL benchmarks](../../apps/server/benchmarks) gate transfer budgets. This fork has no check CI, so run
  `vp run report:wire run --out /tmp/wire.json` locally.

Seed file databases with `layerFixtureDatabase` (`persistence/testkit/fixtureDatabase.ts`), not a raw `NodeSqliteClient.layer`. SQLite's defaults fsync every commit, and replaying the migrations is one commit each, so on a slow or busy disk a raw fixture waits up to 30 seconds. Keep the real settings where the test is about them.

## Waiting for work

Commands commit before side effects finish. Drain [the effect worker](../../apps/server/src/orchestration-v2/EffectWorker.ts)
with `OrchestrationEffectWorkerV2.drain`, await the persisted event or `Deferred`, or take from a
`Queue`. Never poll or sleep to wait for completion.

Use `TestClock.adjust` for time in `it.effect`. Reserve `it.live` for subprocess or network fixtures.
Assert events and counts. Never use elapsed time, retries or per-test timeouts. Put
`// quarantine: #1234 <why>` immediately above a skipped test.

## Web browser tests

In `*.browser.test.ts` or `*.browser.test.tsx`, use `await using screen = await render(...)` from
[render.tsx](../../apps/web/test/render.tsx). For whole-app tests, call `installFakeEnvironment(threads)`
then [`await using app = await openApp(path)`](../../apps/web/test/openApp.tsx).

- Resources dispose in reverse order. Acquire what the first render reads before mounting and what
  the test drives afterwards, so timers and spies release before unmount.
- A helper that waits or clicks after mounting must own the screen in an `AsyncDisposableStack`.
  Transfer ownership with `move()` only on success so a failed wait still unmounts.
- Reset shared mock state in `setup()` at each test's start. Never use lifecycle hooks
  (such as `beforeEach` or `afterEach`) or mutable state at module scope.
- Explain `router: false` in a comment. Pass a fresh element to each `rerender`. Assert with
  `expect.element` or `vi.waitFor`, never animation frames or transition events.

```tsx
it("saves on Enter", async () => {
  const onSave = vi.fn();
  using _now = vi.spyOn(Date, "now").mockReturnValue(0);
  await using screen = await render(<TitleEditor onSave={onSave} />, { router: "/threads/1" });
  await userEvent.type(screen.getByRole("textbox"), "Title{Enter}");
  expect(onSave).toHaveBeenCalledWith("Title");
});
```
