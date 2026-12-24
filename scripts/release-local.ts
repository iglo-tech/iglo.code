#!/usr/bin/env bun

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { cliArchiveFileName, cliReleaseChannelOf } from "@t3tools/shared/cliRelease";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

class ReleaseError extends Schema.TaggedError<ReleaseError>()("ReleaseError", {
  message: Schema.String,
}) {}

const run = Effect.fn("release.run")(function* (script: string, ...args: string[]) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make("bash", ["-euo", "pipefail", "-c", script, "release", ...args], {
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  const status = Number(yield* child.exitCode);
  if (status !== 0)
    return yield* new ReleaseError({ message: `Release step failed (exit ${status}).` });
});

function build(target: "darwin-arm64" | "linux-x64", version: string) {
  const mac = target === "darwin-arm64";
  const channel = cliReleaseChannelOf(version);
  const monitor = `apps/server/dist/resource-monitor/${target}`;
  return `
    test "$(uname -sm)" = "${mac ? "Darwin arm64" : "Linux x86_64"}" || { echo "Expected native ${target}" >&2; exit 1; }
    test "$(bun --version)" = "$(cat .bun-version)" || { echo "Check .bun-version" >&2; exit 1; }
    export IGLO_CODE_TELEMETRY_CHANNEL=${channel} VITE_RELEASE_CHANNEL=${channel}
    export PATH="$PWD/node_modules/.bin:$PATH"
    pnpm install --frozen-lockfile
    bun scripts/update-release-package-versions.ts ${version}
    vp run --filter t3 build
    cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml
    mkdir -p ${monitor}
    cp native/resource-monitor/target/release/iglo-code-resource-monitor ${monitor}/
    bun apps/server/scripts/cli.ts build-exe --target ${target}
    bun scripts/build-cli-archive.ts --platform ${mac ? "mac" : "linux"} --arch ${mac ? "arm64" : "x64"} --version ${version} --output-dir release-cli
    bun scripts/smoke-cli-archive.ts --archive release-cli/${cliArchiveFileName(version, target)} --expect-version ${version}
  `;
}

export const releaseLocal = Effect.fn("releaseLocal")(function* (
  tag: string,
  linuxHost: string,
  buildOnly: boolean,
) {
  if (!/^v\d+\.\d+\.\d+(?:-(?:nightly|preview)\.\d{8}\.\d+)?$/.test(tag)) {
    return yield* new ReleaseError({ message: `Invalid release tag: ${tag}` });
  }
  if (!/^[\w.][\w.@-]*$/.test(linuxHost)) {
    return yield* new ReleaseError({ message: "Expected a Linux SSH host or alias." });
  }
  const version = tag.slice(1);
  const mac = cliArchiveFileName(version, "darwin-arm64");
  const linux = cliArchiveFileName(version, "linux-x64");
  const fs = yield* FileSystem.FileSystem;
  const source = yield* fs.makeTempDirectoryScoped({ prefix: "iglo-release-" });
  const assets = yield* fs.makeTempDirectory({ prefix: "iglo-assets-" });
  yield* Console.log(`Building ${tag}. Release assets: ${assets}`);
  const repo = "iglo-tech/iglo.code";
  const checkAvailable = `
    existing=$(gh api --paginate 'repos/${repo}/releases?per_page=100' --jq '.[] | select(.tag_name == "${tag}") | .id')
    if [[ -n "$existing" ]]; then
      echo "Release or draft already exists for ${tag}. Inspect it before retrying." >&2
      exit 1
    fi
  `;
  if (!buildOnly) yield* run(checkAvailable);
  const verifyTag = `
    ref=refs/tags/${tag}
    local_id=$(git rev-parse --verify "$ref")
    remote_id=$(git ls-remote --exit-code https://github.com/${repo}.git "$ref" | cut -f1)
    test "$local_id" = "$remote_id" || { echo "Tag differs from GitHub" >&2; exit 1; }
  `;
  yield* run(
    `
    ${verifyTag}
    echo "$local_id" > "$1/tag-id"
    git archive "$local_id" -- . ':(exclude).repos' | tar -xf - -C "$1"
    cd "$1"
    ${build("darwin-arm64", version)}
    mv release-cli/${mac} "$2/"
    bun apps/server/scripts/cli.ts release-manifest --version ${version} --output-dir "$2"
  `,
    source,
    assets,
  );

  // Keep stdout exclusively for the checked archive. SSH needs neither GitHub credentials nor a checkout.
  const remote = `
    export TMPDIR="\${TMPDIR:-/var/tmp}"
    work=$(mktemp -d)
    trap 'rm -rf "$work"' EXIT
    cd "$work"
    tar -xf -
    {
      ${build("linux-x64", version)}
      cd release-cli
      sha256sum ${linux} > linux.sha256
    } >&2
    tar -cf - ${linux} linux.sha256
  `;
  yield* run(
    `
    git archive "$(cat "$1/tag-id")" -- . ':(exclude).repos' | ssh -T -o BatchMode=yes "$2" "$3" | tar -xf - -C "$4" ${linux} linux.sha256
    cd "$4"
    shasum -a 256 -c linux.sha256
    rm linux.sha256
    shasum -a 256 ${mac} ${linux} release.json > SHA256SUMS
    cat SHA256SUMS
  `,
    source,
    linuxHost,
    `bash -euo pipefail -c '${remote.replaceAll("'", "'\\''")}'`,
    assets,
  );
  if (buildOnly) return;
  const flags =
    cliReleaseChannelOf(version) === "stable" ? "--latest" : "--prerelease --latest=false";
  yield* run(
    `
    ${verifyTag}
    ${checkAvailable}
    test "$local_id" = "$(cat "$1/tag-id")"
    cd "$2"
    export GH_REPO=${repo}
    gh release create ${tag} ${mac} ${linux} release.json SHA256SUMS --verify-tag --draft --title "${tag}" --generate-notes ${flags}
    gh release edit ${tag} --draft=false ${flags}
  `,
    source,
    assets,
  );
  yield* fs.remove(assets, { recursive: true });
});

const command = Command.make(
  "release-local",
  {
    tag: Argument.String("tag"),
    linuxHost: Flag.String("linux-host"),
    buildOnly: Flag.Boolean("build-only").pipe(Flag.withDefault(false)),
  },
  ({ tag, linuxHost, buildOnly }) => releaseLocal(tag, linuxHost, buildOnly).pipe(Effect.scoped),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
