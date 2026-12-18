# Releases and deployments

> For maintainers. Using iglo.code? See [docs/user](../user/).

Checks and releases run on maintainer hardware. Tag pushes do not start Actions, publish
to npm or deploy anything. Hosted Apple Silicon capacity can run out before a build starts.

## Publish a release

Use an Apple Silicon Mac with GitHub CLI authenticated for release writes and a trusted
native Linux x64 host reachable over SSH. Both need Node and pnpm from `package.json`,
Bun from `.bun-version`, stable Rust and the native build tools on PATH. Check the Linux
host with a non-interactive SSH session. Its shell must keep stdout clean for archive
transfer. Use disk-backed temporary storage with several GB free on each host (Linux
defaults to `/var/tmp` when `TMPDIR` is unset).

Run the [pre-push checks](./00_development.md#pre-push-checks). For stable, commit the
version bump first. Nightly and preview builds can tag the selected commit directly.

```sh
version=1.2.3
bun scripts/update-release-package-versions.ts "$version"
git commit -am "chore(release): v$version" && git push origin HEAD:main
git tag "v$version" && git push origin "v$version"
```

From the repository root on the Mac, substitute your Linux SSH alias below. If you tagged
elsewhere, fetch the tag first. Install dependencies with `vp i --frozen-lockfile`.

```sh
bun scripts/release-local.ts "v$version" --linux-host linux-builder
```

[The publisher](../../scripts/release-local.ts) checks the tag against GitHub and exports
the same Git object to both hosts. Bun AOT needs native hardware for both compilation and
execution, so do not substitute a Rosetta container. Each host builds the web client,
server and resource monitor, packages its archive and runs the archive smoke test.
The Mac verifies the Linux transfer and writes `SHA256SUMS` for both archives and
`release.json`. Only `darwin-arm64` and `linux-x64` ship.

Add `--build-only` to skip GitHub publication. Remove the printed asset directory
after inspection or after a failed attempt. Successful publication removes it automatically.

## Recover a release

Check `gh release view "v$version"` first. Leave a complete published release alone.
If publication stopped at a draft, verify the assets and checksums before publishing it
with the channel flags below, or delete only the incomplete draft and keep the tag.
Retry the local command for the same tag. Do not run two publishers at once.

If local hardware is unavailable, the [manual workflow](../../.github/workflows/iglo-release.yml)
builds and publishes both targets on hosted runners, subject to macOS capacity.
Dispatch from main with the existing tag as input.

```sh
gh workflow run iglo-release.yml --ref main -f tag="v$version"
```

The tag picks the channel, matching [release naming](../../packages/shared/src/cliRelease.ts):

| Tag                         | Channel | Release flags            |
| --------------------------- | ------- | ------------------------ |
| `vX.Y.Z`                    | stable  | latest                   |
| `vX.Y.Z-nightly.YYYYMMDD.N` | nightly | prerelease, never latest |
| `vX.Y.Z-preview.YYYYMMDD.N` | preview | prerelease, never latest |

The installer resolves stable through `/releases/latest`, and nightly or preview by listing
releases, so a stable release must be the latest one. `iglo.code update` lists releases newest
first and skips drafts, so the publisher releases its draft only after every asset is attached.

macOS archives are signed ad hoc by default. Local builds use a Developer ID Application identity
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
