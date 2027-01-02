# Upstream sync traps

Lessons from past imports. The procedure is the
[sync-upstream skill](../../.agents/skills/sync-upstream/SKILL.md), and
[fork-differences.md](../../.agents/skills/sync-upstream/fork-differences.md) says what to preserve.

## Merging and resolving conflicts

- Merge with `git -c rerere.enabled=false merge …`. Recorded resolutions from earlier syncs replay with only a one-line notice and have dropped fork code.
- Resolve hunk by hunk. `git checkout --ours <file>` on a conflicted file also discards the upstream hunks that merged cleanly. `git checkout -m <file>` brings the conflict markers back.
- Never undo an experiment with `git checkout -- <path>` during a merge. It also reverts your unstaged fixes. Commit or copy them first.
- When `origin/main` moves during a sync, merge it into the sync branch. A rebase flattens the upstream merge and loses the merge base. If you redo the merge instead, rerun the identity check: renames made in files that merged cleanly exist only in the old merge commit.
- For a `pnpm-lock.yaml` conflict, restore the fork's lockfile with `git checkout HEAD -- pnpm-lock.yaml`, then regenerate it. Starting from upstream's lockfile brings in unrelated version changes.

## Clean merges that break the fork

- Upstream can rewrite a line the fork's behavior depends on without causing a conflict. Test every fork difference the import touches, not only the files that conflicted.
- In `ThreadLaunchService`, the fork records `createdWorktreePath` only when a worktree is claimed. Do not take back upstream's assignment after `createWorktree`: cancelling a resumed launch would then delete a checkout the launch does not own.
- Run `bun apps/server/src/bin.ts --version` right after the merge. An import of a Node-only builtin such as `node:sea` stops the CLI at startup while type checks, lint and unit tests still pass.
- Fork-only tests break without conflicts when upstream adds a service dependency, a required method or a stricter lint rule. List them by comparing `git ls-files` with `git ls-tree -r --name-only <upstream>`, run them, and run the full pre-push `vp run check`. A check of changed files misses a rule that now fails in an unchanged fork file.
- Upstream dispatches its `__*` worker commands in `binMain.ts`, which `fork-scope.ts` prunes without a notice. Diff that file between the two upstream revisions and port each new command to `apps/server/src/bin.ts`. A missing one fails only when its worker runs.
- Upstream code that parses a worker's stderr expects Node's `Error: …` line. Bun prints `error: …`, or only `EACCES: …` for a system error.
- An upstream test that starts the server with `process.execPath` runs it in Node, and the fork's CLI exits 1 there. Start it with `bun`.
- When upstream code requires a service the fork removed, the type error can appear far away, where the server or CLI layers are composed. Look in the import for the new use of that service.
- Upstream holds running progress (text, tool calls, token counts) in `ProgressBuffer` for up to 10 seconds and never writes it to `orchestration_events`. Fork code that reads projection tables with its own SQL must call `ProgressBuffer.flush` first, as `ThreadUsageService` does, and must not look for progress in the event table.

## Migrations

- Four fork-only migrations sit in upstream's sequence. An upstream migration numbered 103 to 173 has its number plus 3 here, and one from 174 on its number plus 4. `FORK_ONLY_MIGRATIONS` is the source of truth for the offset.
- Git carries upstream edits into renumbered files but not the numbers inside them. Shift `toMigrationInclusive` in new tests and any migration id in constants or comments, and move a new upstream migration test to the fork's number.
- Run `055_OrchestrationV2.test.ts` and `reconcileV2PreviewMigration.test.ts`. They derive the expected lists from `migrationManifest`, so a new migration needs no edit. If `RELEASED_MIGRATIONS` fails, the import renumbered or renamed a released migration: fix the migration, not the list. Append newly released migrations to that list to pin them too.

## Names the identity check misses

`check-fork-identity.ts` passes these forms, so also search the lines the import added:

- MCP tool names in regexes and prose, and quoted names of tool families its rule does not list. Fork tools have no prefix.
- A bare `"t3-code"` in an array or constant (a new provider package brings its own `T3_MCP_SERVER`, which must be `iglo-code` or its tool approvals stop matching), and `t3code-` in regexes, systemd scope or slice names.
- `t3_`-prefixed tool names inside recorded replay transcripts (`apps/server/testkit/fixtures/**/*.ndjson`). The replay then fails with a frame mismatch on the instruction text, or times out.
- `T3_*` variables outside a direct environment read, such as in template strings, shell text and `vi.stubEnv`.
- A bare `"t3"` file name in path joins, and `[\\/]t3` in regexes.
- Release URLs, archive names and install commands that point at upstream, other than the `npx` and `bunx` forms.

A test fixture with the upstream name can hide a real runtime bug, so check the code it exercises too.

## Generated and structured files

- Translation catalogs: merge by key from the three Git stages, treating array values as single values. Then run `vp run i18n:generate` in `apps/web` and format the result. A reworded or renamed English string gets a new key filled with English, so copy its translations over by hand.
- `agentContextBudget.json`: use the values `AgentContextBudget.test.ts` measures, never either side of the conflict.
- Eval cases (`*.ndjson`): merge by `id`, then apply the fork's names.
- Exports whose only users were the removed native apps go into `ignoreIssues` in `knip.jsonc`.
- `@t3tools/contracts` has no barrel: a fork-only contracts module needs its own entry in the `exports` of `packages/contracts/package.json`.
- When upstream moves settings code into `packages/client-runtime`, fork edits to the old web file (links, wording) are lost without a conflict. Compare the moved code with the fork's old file.
- Fork-only tests that break the mock rule go into `oxlint-plugin-t3code/legacy-mock-soup-allowlist.json`.

## Proving a failure is not from the sync

- Run only the failing test files in a separate worktree of the commit before the merge, and compare the lists of failures. Pass an absolute path to `git worktree add`; a path inside the checkout can be committed as a nested repository.
- To check upstream's own behavior, use the upstream tag. The filtered commit lacks patches its lockfile needs.
