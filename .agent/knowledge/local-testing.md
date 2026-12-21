# Local testing traps

Causes of local failures that are not regressions. The commands are in
[development checks](../../docs/operations/00_development.md#checks).

## A test fails only on this machine

- **Node version.** Use the version pinned in `package.json`. Older versions lack APIs such as `Uint8Array.fromBase64` and decode some text differently.
- **Vitest under Bun.** Run Vitest on Node, not with `bun --bun`. Bun lacks some APIs tests use, such as `module.stripTypeScriptTypes`. Tests that need the server CLI find Bun themselves.
- **macOS temp folder.** `/var` is a symlink to `/private/var`, which breaks tests that compare paths. Retry with `TMPDIR=$(realpath "$TMPDIR")`.
- **macOS file names.** The default file system ignores case, so tests of Linux path casing can fail there.
- **Load.** Browser tests can time out or report no tests while another suite runs. Rerun the file alone before you treat it as a regression.

Before you blame a branch, run the same file on `main`. Do not keep a list of known failures: it goes stale within days.

## Web client regression

- `T3_WEB_REGRESSION_BROWSER` must point at the full Chrome for Testing executable, in the version pinned in [PreviewBrowser.ts](../../apps/server/src/preview/PreviewBrowser.ts). `chrome-headless-shell` does not work.
- Do not edit server source while the `source` run is active. `bun --watch` restarts the server and the run fails.
