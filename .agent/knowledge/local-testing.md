# Local testing traps

Causes of local failures that are not regressions. The commands are in
[development checks](../../docs/operations/00_development.md#checks).

## A test fails only on this machine

- **Node version.** Use the version pinned in `package.json`. Older versions lack APIs such as `Uint8Array.fromBase64` and decode some text differently.
- **Vitest under Bun.** Run Vitest on Node, not with `bun --bun`. Bun lacks some APIs tests use, such as `module.stripTypeScriptTypes`. Tests that need the server CLI find Bun themselves.
- **Your Git config.** Tests ignore your global and system Git config (`packages/shared/src/testing/gitEnv.ts`), so a green run does not cover a user's settings such as `feature.manyFiles`. Set the key in the fixture repository to test one.
- **macOS temp folder.** `/var` is a symlink to `/private/var`, which breaks tests that compare paths. Retry with `TMPDIR=$(realpath "$TMPDIR")`.
- **macOS file names.** The default file system ignores case, so tests of Linux path casing can fail there.
- **Slow disk sync.** `Workflows.test.ts` commits to a real SQLite file thousands of times and can pass its time limit on a disk with slow `fsync`. Rerun it with `TMPDIR` on `/dev/shm`. Keep `TMPDIR` short: tests that open Unix sockets fail with `EINVAL` when the path passes 107 bytes.
- **Load.** Browser tests can time out or report no tests while another suite runs. Rerun the file alone before you treat it as a regression.
- **Containers starting or stopping.** Each virtual network interface they add or remove makes Chromium abort open requests, so browser tests fail with `Failed to fetch dynamically imported module` and no failed assertion. `DEBUG=pw:protocol` shows `net::ERR_NETWORK_CHANGED`. Rerun once the containers settle.
- **Cursor sandbox on Ubuntu.** AppArmor blocks it, so live Cursor tests fail with `sandboxing is not supported in this environment`. Allow it once with the [AppArmor profile](../../docs/user/providers-grok.md#sandbox-blocked-on-ubuntu).
- **A `node_modules` above `TMPDIR`.** Running Vite from a config in the temp folder leaves one there, and `cursor-sdk-packaging.test.ts` refuses to run below it. Use another `TMPDIR`.

Before you blame a branch, run the same file on `main`. Do not keep a list of known failures: it goes stale within days.

## A test leaves files in the checkout

A child process started with `HOME` empty or set to `process.cwd()` writes its caches into the checkout. Bun uses `Library/Caches/bun` on macOS and the ignored `.bun` on Linux, so a leak seen on a Mac reproduces on Linux as `.bun`. Give fixtures a temporary `HOME`.

## Web client regression

- `T3_WEB_REGRESSION_BROWSER` must point at the full Chrome for Testing executable, in the version pinned in [PreviewBrowser.ts](../../apps/server/src/preview/PreviewBrowser.ts). `chrome-headless-shell` does not work.
- Do not edit server source while the `source` run is active. `bun --watch` restarts the server and the run fails.
