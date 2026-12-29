# Release and update traps

Operational traps for building, publishing, and rolling out iglo.code. See
[03_release.md](../../docs/operations/03_release.md) and
[updating.md](../../docs/user/updating.md) for full procedures.

## Version strings and tags

- **Bare semver for `update`, `v` prefix for tags.** `iglo.code update <version>` (and `IGLO_CODE_VERSION`) requires bare semver **without** a leading `v` (e.g. `1.11.0`, not `v1.11.0`; a leading `v` is rejected as invalid). Git tags, GitHub Releases, and `scripts/release-local.ts` require the `v` prefix (`vX.Y.Z`).

## Local release builds

- **Native hardware and toolchain prerequisites.** `bun scripts/release-local.ts vX.Y.Z --linux-host <ssh-host>` requires a native Apple Silicon Mac (`Darwin arm64`, never Rosetta, which breaks Bun AOT) and a native Linux x64 host (`Linux x86_64`) over non-interactive SSH with clean stdout. Both hosts must match `.bun-version` and have `vp`, `bun`, `pnpm`, `cargo`, and `gh` (on the Mac) on `PATH`.

## macOS SSH Keychain and TCC permissions

- **Locked Keychain over SSH.** In non-interactive macOS SSH sessions the login Keychain is locked, causing `gh` to fail with HTTP 401 and `codesign` to fail with `errSecInternalComponent`. Run `scripts/release-local.ts` or signed `iglo.code update` over SSH via a one-off GUI `launchd` job (`launchctl bootstrap gui/$(id -u) <plist>` with `RunAtLoad` true and `KeepAlive` false — never `launchctl submit`, which keeps the job alive and restarts it on failure exits). Afterward, run `launchctl bootout` and delete the temporary plist, worktree, and log.
- **TCC permissions bind to the fixed launcher.** macOS Accessibility, Screen Recording, and Full Disk Access permissions bind to the single Developer ID-signed launcher at `~/.iglo.code/runtime/launcher/iglo.code` (configured via `IGLO_CODE_SERVICE_SIGN_IDENTITY` and requested interactively with `iglo.code service permissions`; review stale paths with `iglo.code service permissions --cleanup`).

## GitHub API rate limits during updates

- **HTTP 403 fallback.** Unauthenticated `iglo.code update` queries the GitHub Releases API and can hit HTTP 403 rate limits. Supply `--github-token` / `GH_TOKEN` / `GITHUB_TOKEN`, pass an exact bare version, or fall back to `IGLO_CODE_VERSION=<version> sh scripts/install.sh` (which fetches the release archive directly) followed by `iglo.code service install`.

## Live fleet rollouts and cleanup

- **Publish archives before serving a newer client.** Connected servers self-update to the web client's exact version, so every target archive must be published on GitHub Releases before any server serves that client version.
- **Update remote hosts before the orchestrating host.** During a fleet rollout, update remote hosts first and update the orchestrating host last through a detached job (`systemd-run --user` on Linux or a one-off `launchd` job on macOS so stopping the service does not terminate the updater), then verify health and resume active turns.
- **Clean up release artifacts.** Delete temporary release worktrees, preview/`--build-only` asset directories, and temporary build/update plists and logs right after a release to prevent multi-GB disk buildup.
