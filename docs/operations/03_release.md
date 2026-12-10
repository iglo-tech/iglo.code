# Releases and deployments

> For maintainers. Using iglo.code? See [docs/user](../user/).

Checks run locally before pushing; the fork has no check CI. Release archives build and publish
on GitHub Actions. Nothing is published to npm, and tags do not deploy web previews or production.

## Publish a release

Run the [pre-push checks](./00_development.md#pre-push-checks). Set the version in the package
manifests and commit it, then push the tag:

```sh
version=1.2.3
bun scripts/update-release-package-versions.ts "$version"
git commit -am "chore(release): v$version" && git push origin HEAD:main
git tag "v$version" && git push origin "v$version"
```

The tag push starts [the release workflow](../../.github/workflows/iglo-release.yml). It builds
`darwin-arm64` on a hosted Apple Silicon runner and `linux-x64` on a hosted Ubuntu runner (Bun AOT
cannot cross-compile, and the AOT server does not run under Rosetta), smoke-tests both archives,
writes `release.json` and `SHA256SUMS`, and publishes them with the channel's release flags.
Releases carry only those two archives; the installer and `iglo.code update` fail on
`darwin-x64` and `linux-arm64`. To retry a tag, delete its release and run the workflow again
from the Actions tab or with `gh workflow run iglo-release.yml -f tag=v$version`. Follow a run
with `gh run watch`; its run list entry is named after the tag.

The tag picks the channel, matching [release naming](../../packages/shared/src/cliRelease.ts):

| Tag                         | Channel | Release flags            |
| --------------------------- | ------- | ------------------------ |
| `vX.Y.Z`                    | stable  | latest                   |
| `vX.Y.Z-nightly.YYYYMMDD.N` | nightly | prerelease, never latest |
| `vX.Y.Z-preview.YYYYMMDD.N` | preview | prerelease, never latest |

The installer resolves stable through `/releases/latest`, and nightly or preview by listing
releases, so a stable release must be the latest one. `iglo.code update` lists releases newest
first and skips drafts, so the workflow publishes its draft only after every asset is attached.

Release macOS archives are signed ad hoc; a local build uses a Developer ID Application identity
when `IGLO_CODE_CLI_MAC_SIGN_IDENTITY` names one in the keychain. `curl` does not quarantine downloads, so ad hoc signing is
enough for the installer.

## Build a standalone archive by hand

Build on the archive's target host. For example, on Linux x64:

```sh
vp i --frozen-lockfile
vp run --filter t3 build
cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml
mkdir -p apps/server/dist/resource-monitor/linux-x64
cp native/resource-monitor/target/release/iglo-code-resource-monitor apps/server/dist/resource-monitor/linux-x64/
bun apps/server/scripts/cli.ts build-exe --target linux-x64
version=$(bun -p "require('./apps/server/package.json').version")
bun scripts/build-cli-archive.ts --platform linux --arch x64 --version "$version" --output-dir release-cli
bun scripts/smoke-cli-archive.ts --archive "release-cli/iglo.code-$version-linux-x64.tar.gz" --expect-version "$version"
```

Use the pinned Bun version in `.bun-version`; `vp` must be on PATH, since archive packaging runs
`vp install`. `build-exe` compiles the server ahead of time (`bun build --compile --aot`) on the target host
itself. Until stable Bun ships `--aot` (tracked in `#121`), it installs `BUN_AOT_RELEASE` (Bun
`canary`) into the user cache for the compile step only. The archive
carries the web client, native assets, disk-backed SDK dependencies, and the pinned stable
interpreter at `runtime/bun` for helper scripts, so installed execution needs no system Node,
npm, or Bun. Installers and updates download from `iglo-tech/iglo.code` and never fall back to
upstream. An explicit `IGLO_CODE_RELEASE_BASE_URL` can point at a mirror laid out like GitHub's
release downloads.

## Server self-update release invariant

Connected servers update to the client's exact version, not to the newest release. Servers that
update themselves download that version's archive from the GitHub Release; others are shown an
installer command pinned to it (`IGLO_CODE_VERSION=<version>`). A client served by one server can
ask another connected environment to update, so every version's release archives must be
published before that version's server serves its client. Otherwise the **Update server** action
targets a release that does not exist yet.

For a release smoke test, connect the new client to a server on the previous version and verify
that the update action reconnects to the matching server. When the release adds database
migrations, verify that the remote update applies them and reconnects. A failed trial must
restore the database snapshot and restart the previous server. If the installed launcher does
not support the target protocol, verify that the update stops before restart and run
`iglo.code service update` once on the server machine. Also test the manual update guidance when
those environments are available.
