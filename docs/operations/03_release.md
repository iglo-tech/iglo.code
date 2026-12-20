# Releases and deployments

> For maintainers. Using iglo.code? See [docs/user](../user/).

Checks and releases run on maintainer hardware. Tag pushes do not start Actions, publish
to npm or deploy anything. Hosted Apple Silicon capacity can run out before a build starts.

## Choose the version

Start on up-to-date `main`. Check that the server manifest matches the latest published
stable tag. If a release is unfinished, [recover it](#recover-a-release) first.

```sh
(
  set -e
  git fetch origin --tags
  previous=v$(bun -p "require('./apps/server/package.json').version")
  published=$(gh release view --json tagName --jq .tagName)
  if [ "$previous" != "$published" ]; then
    echo "Manifest $previous differs from published $published. Sync main or recover the unfinished release first." >&2
    exit 1
  fi
  git log --oneline "$previous..HEAD"
  git diff --stat "$previous..HEAD"
)
```

Review the net effect on iglo.code users, operators and integrations. Include changes
from upstream that survived the merge. Ignore reverted changes, excluded platforms and
upstream's version number. Commit prefixes are clues. Check the actual behavior.

Use the **first matching row** for the whole release. Examples start from `1.0.108`.

| Bump  | What changed since stable?                                                    | Example                                                                         | Next version |
| ----- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------ |
| Major | A supported setup, workflow or integration breaks or requires manual changes. | Removing `--lan` forces LAN users to switch to Tailscale Serve.                 | `2.0.0`      |
| Minor | Users can do something new while existing setups keep working.                | Add workflow controls in the sidebar, a provider, a CLI option or an MCP tool.  | `1.1.0`      |
| Patch | Existing behavior is restored or improved without adding a capability.        | Fix duplicate photo sends, reduce memory use or ship a compatible security fix. | `1.0.109`    |
| Skip  | Nothing changes in the shipped product.                                       | Only contributor docs, tests or release tooling changed.                        | Unchanged    |

An automatic database migration takes the level of the change it supports. A required
manual migration is major. For a major release, add migration steps for affected users
to the generated GitHub release notes. Ten fixes still make a patch. One new capability alongside
them makes a minor. Record the deciding change in the stable release commit body.

## Publish a release

Use an Apple Silicon Mac with GitHub CLI authenticated for release writes and a trusted
native Linux x64 host reachable over SSH. Both need Node and pnpm from `package.json`,
Bun from `.bun-version`, stable Rust and the native build tools on PATH. Check the Linux
host with a non-interactive SSH session. Its shell must keep stdout clean for archive
transfer. Use disk-backed temporary storage with several GB free on each host (Linux
defaults to `/var/tmp` when `TMPDIR` is unset).

Run the [pre-push checks](./00_development.md#pre-push-checks). For stable, commit the
version bump first. Set `bump` and `reason` from the review above. For example, when
adding a provider, use the following commands on a clean checkout.

```sh
bump=minor
reason="Users can run threads with a new provider."
version=$(bun scripts/resolve-release-version.ts --bump "$bump") &&
bun scripts/update-release-package-versions.ts "$version" &&
git commit -am "chore(release): v$version" -m "$bump — $reason" &&
git push origin HEAD:main &&
git tag "v$version" && git push origin "v$version"
```

For nightly and preview, use the same impact review and tag the selected commit directly.
Run `bun scripts/resolve-nightly-release.ts --bump "$bump" --channel nightly --date YYYYMMDD --run-number N --sha "$(git rev-parse HEAD)"`
with the UTC date and a positive build number. Use `--channel preview` for preview builds.
Use the printed `version` and `tag` without committing manifest edits.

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

Use the exact tag as the GitHub release title on every channel. The installer, updater
and iglo.tech read the tag directly. The tag picks the channel, matching
[release naming](../../packages/shared/src/cliRelease.ts).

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
itself using the pinned stable Bun. The archive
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
