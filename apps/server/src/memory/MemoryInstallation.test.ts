// oxlint-disable effecttsgo/node-builtin-import -- Effect has no incremental digest.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as NodeCrypto from "node:crypto";

import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as MemoryBinaryResolver from "./MemoryBinaryResolver.ts";
import * as MemoryInstallation from "./MemoryInstallation.ts";

const LATEST_URL = "https://github.com/iglo-tech/iglo.memory/releases/latest";
const ASSET = "iglo.memory-darwin-arm64.tar.gz";
const APPLE_SILICON: MemoryInstallation.MemoryHostFacts = {
  platform: "darwin",
  arch: "arm64",
  rosetta: false,
  libc: undefined,
  cpuFlags: null,
};

interface FakeRelease {
  readonly bytes: Uint8Array;
  readonly sha256: string;
  /** What SHA256SUMS lists instead of the real digest. */
  listedSha256?: string;
  /** Sends one chunk, then never finishes. */
  hang?: boolean;
  /** The tarball request never gets a response. */
  stall?: boolean;
}

/** A local stand-in for GitHub: the `releases/latest` redirect, SHA256SUMS, and the tarballs. */
const makeHarness = Effect.fn("makeHarness")(function* (
  input: {
    readonly host?: MemoryInstallation.MemoryHostFacts;
    readonly settings?: Partial<ServerSettings>;
    readonly baseDir?: string;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-install-" }),
  );
  const baseDir = input.baseDir ?? path.join(root, "home");
  const releases = new Map<string, FakeRelease>();
  const requests: Array<string> = [];
  const server = { latest: "0.2.0" };
  let settings: ServerSettings = { ...DEFAULT_SERVER_SETTINGS, ...input.settings };
  const patches: Array<ServerSettingsPatch> = [];
  const stalled = yield* Deferred.make<void>();

  const publish = Effect.fn("publish")(function* (
    version: string,
    options: {
      readonly reports?: string;
      readonly exitCode?: number;
      readonly symlink?: boolean;
    } = {},
  ) {
    const folder = path.join(root, `release-${version}-${releases.size}`);
    yield* fs.makeDirectory(folder, { recursive: true });
    const executable = path.join(folder, "iglo.memory");
    if (options.symlink) {
      yield* fs.symlink("/bin/sh", executable);
    } else {
      yield* fs.writeFileString(
        executable,
        `#!/bin/sh\necho '{"version":"${options.reports ?? version}"}'\nexit ${options.exitCode ?? 0}\n`,
      );
      yield* fs.chmod(executable, 0o755);
    }
    yield* fs.writeFileString(path.join(folder, "LICENSE"), "MIT\n");
    const archive = path.join(root, `${version}-${releases.size}.tar.gz`);
    const tar = yield* runner.run({
      command: "tar",
      args: ["-czf", archive, "-C", folder, "iglo.memory", "LICENSE"],
    });
    assert.equal(tar.code, 0, tar.stderr);
    const bytes = yield* fs.readFile(archive);
    const release: FakeRelease = {
      bytes,
      sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
    };
    releases.set(version, release);
    return release;
  });

  const respond = (request: Parameters<Parameters<typeof HttpClient.make>[0]>[0]) => {
    requests.push(`${request.method} ${request.url}`);
    if (request.url === LATEST_URL) {
      return new Response(null, {
        status: 302,
        headers: {
          location: `https://github.com/iglo-tech/iglo.memory/releases/tag/v${server.latest}`,
        },
      });
    }
    const match = /\/releases\/download\/v([^/]+)\/([^/]+)$/u.exec(request.url);
    const release = match ? releases.get(match[1] ?? "") : undefined;
    if (match === null || release === undefined) return new Response(null, { status: 404 });
    if (match[2] === "SHA256SUMS") {
      return new Response(`${release.listedSha256 ?? release.sha256}  ${ASSET}\n`);
    }
    if (match[2] !== ASSET) return new Response(null, { status: 404 });
    if (!release.hang) return new Response(release.bytes);
    return new Response(
      new ReadableStream({
        start: (controller) => controller.enqueue(release.bytes.slice(0, 16)),
      }),
    );
  };

  const services = Layer.mergeAll(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        [...releases].some(
          ([version, release]) => release.stall && request.url.endsWith(`/v${version}/${ASSET}`),
        )
          ? Deferred.succeed(stalled, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.sync(() => HttpClientResponse.fromWeb(request, respond(request))),
      ),
    ),
    Layer.succeed(ProcessRunner.ProcessRunner, runner),
    Layer.mock(ServerSettingsService.ServerSettingsService)({
      getSettings: Effect.sync(() => settings),
      updateSettings: (patch) =>
        Effect.sync(() => {
          patches.push(patch);
          settings = { ...settings, memory: { ...settings.memory, ...patch.memory } };
          return settings;
        }),
      streamChanges: Stream.never,
    }),
    Layer.succeed(HostProcess.Environment, { PATH: "/usr/bin:/bin" }),
  );

  const start = () =>
    MemoryInstallation.makeMemoryInstallation({
      baseDir,
      host: input.host ?? APPLE_SILICON,
    }).pipe(Effect.provide(services));
  const { installation, scheduledCheck, managedInstallTurnedOn } = yield* start();

  const settle = installation.changes.pipe(
    Stream.filter((status) => status.state !== "installing"),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
  const managed = path.join(baseDir, "tools", "iglo.memory");
  const readActive = fs
    .readFileString(path.join(managed, "active.json"))
    .pipe(Effect.map((text) => JSON.parse(text) as { version: string }));
  const versionDirectories = fs
    .readDirectory(managed)
    .pipe(Effect.map((entries) => entries.filter((entry) => /^\d/u.test(entry)).toSorted()));
  return {
    installation,
    scheduledCheck,
    managedInstallTurnedOn,
    stalled,
    services,
    start,
    server,
    publish,
    requests,
    patches,
    settle,
    root,
    baseDir,
    managed,
    readActive,
    versionDirectories,
    setSettings: (next: Partial<ServerSettings>) => {
      settings = { ...settings, ...next };
    },
  };
});

it.layer(Layer.provideMerge(ProcessRunner.layer, NodeServices.layer))(
  "MemoryInstallation",
  (it) => {
    it.effect(
      "installs the latest release, verified and staged, behind an atomic active.json",
      () =>
        Effect.gen(function* () {
          const h = yield* makeHarness({
            settings: { memory: { ...DEFAULT_SERVER_SETTINGS.memory, managedInstall: false } },
          });
          yield* h.publish("0.2.0");
          assert.equal((yield* h.installation.status).state, "notInstalled");

          const started = yield* h.installation.install;
          assert.equal(started.state, "installing");
          const done = yield* h.settle;

          assert.deepInclude(done, {
            state: "installed",
            phase: null,
            version: "0.2.0",
            latestVersion: "0.2.0",
            updateAvailable: false,
            lastError: null,
          });
          assert.deepEqual(yield* h.readActive, { version: "0.2.0" });
          assert.deepEqual(yield* h.versionDirectories, ["0.2.0"]);
          assert.equal(
            yield* h.installation.acquire.pipe(Effect.scoped),
            `${h.managed}/0.2.0/iglo.memory`,
          );
          // Installing turns managed install on so a restart keeps it current.
          assert.deepEqual(h.patches, [{ memory: { managedInstall: true } }]);
          // The settings watcher sees that change; the install already covered it.
          const requestsAfterInstall = h.requests.length;
          yield* h.managedInstallTurnedOn;
          assert.equal(h.requests.length, requestsAfterInstall);
          // Staging directories are gone once the release is active.
          const entries = yield* (yield* FileSystem.FileSystem).readDirectory(h.managed);
          assert.deepEqual(entries.toSorted(), ["0.2.0", "active.json"]);

          // A restart adopts the active copy without asking GitHub.
          const requestsBefore = h.requests.length;
          const restarted = yield* h.start();
          assert.deepInclude(yield* restarted.installation.status, {
            state: "installed",
            version: "0.2.0",
          });
          assert.equal(h.requests.length, requestsBefore);
        }),
    );

    it.effect("rejects a download whose SHA-256 does not match SHA256SUMS", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const release = yield* h.publish("0.2.0");
        release.listedSha256 = "0".repeat(64);
        yield* h.installation.install;
        const done = yield* h.settle;
        assert.equal(done.state, "notInstalled");
        assert.match(done.lastError ?? "", /SHA-256/u);
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(`${h.managed}/active.json`));
        assert.deepEqual(yield* h.versionDirectories, []);
      }),
    );

    it.effect("refuses an archive with anything but plain files and directories", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.publish("0.2.0", { symlink: true });
        yield* h.installation.install;
        const done = yield* h.settle;
        assert.equal(done.state, "notInstalled");
        assert.match(done.lastError ?? "", /unsafe entries/u);
        assert.deepEqual(yield* h.versionDirectories, []);
      }),
    );

    it.effect(
      "keeps the previous version when the new binary fails its staged --version check",
      () =>
        Effect.gen(function* () {
          const h = yield* makeHarness();
          yield* h.publish("0.2.0");
          yield* h.installation.install;
          yield* h.settle;

          for (const broken of [{ reports: "0.2.0" }, { exitCode: 1 }]) {
            h.server.latest = "0.3.0";
            yield* h.publish("0.3.0", broken);
            yield* h.installation.update;
            const done = yield* h.settle;
            assert.deepInclude(done, {
              state: "installed",
              version: "0.2.0",
              latestVersion: "0.3.0",
              updateAvailable: true,
            });
            assert.match(done.lastError ?? "", /previous copy is unchanged/u);
            assert.deepEqual(yield* h.readActive, { version: "0.2.0" });
            assert.deepEqual(yield* h.versionDirectories, ["0.2.0"]);
          }
        }),
    );

    it.effect("switches active.json to an update and prunes the old version", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.publish("0.2.0");
        yield* h.installation.install;
        yield* h.settle;

        // A command still running on 0.2.0 keeps its directory until it finishes.
        yield* Effect.gen(function* () {
          const running = yield* h.installation.acquire;
          h.server.latest = "0.3.0";
          yield* h.publish("0.3.0");
          yield* h.installation.update;
          assert.deepInclude(yield* h.settle, { state: "installed", version: "0.3.0" });
          assert.deepEqual(yield* h.readActive, { version: "0.3.0" });
          assert.deepEqual(yield* h.versionDirectories, ["0.2.0", "0.3.0"]);
          assert.equal(running, `${h.managed}/0.2.0/iglo.memory`);
        }).pipe(Effect.scoped);

        // An update that finds nothing newer keeps the copy and prunes what the lease held.
        yield* h.installation.update;
        assert.deepInclude(yield* h.settle, { version: "0.3.0", updateAvailable: false });
        assert.deepEqual(yield* h.versionDirectories, ["0.3.0"]);
      }),
    );

    it.effect("cancels a running install and leaves nothing behind", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const release = yield* h.publish("0.2.0");
        release.hang = true;
        yield* h.installation.install;
        yield* h.installation.changes.pipe(
          Stream.filter((status) => status.phase === "downloading"),
          Stream.runHead,
        );
        yield* h.installation.cancel;
        const done = yield* h.settle;
        assert.deepInclude(done, { state: "notInstalled", lastError: null, version: null });
        assert.deepEqual(yield* (yield* FileSystem.FileSystem).readDirectory(h.managed), []);
      }),
    );

    it.effect("removes the managed copy, turns managed install off, and refuses while in use", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.publish("0.2.0");
        yield* h.installation.install;
        yield* h.settle;

        const busy = yield* Effect.gen(function* () {
          yield* h.installation.acquire;
          return yield* h.installation.remove.pipe(Effect.flip);
        }).pipe(Effect.scoped);
        assert.deepInclude(busy, { _tag: "MemoryInstallError", operation: "remove" });

        assert.deepInclude(yield* h.installation.remove, {
          state: "notInstalled",
          version: null,
        });
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(h.managed));
        assert.isNull(yield* h.installation.acquire.pipe(Effect.scoped));
        assert.deepEqual(h.patches.at(-1), { memory: { managedInstall: false } });
        // Update needs a managed copy to update.
        const update = yield* h.installation.update.pipe(Effect.flip);
        assert.deepInclude(update, { _tag: "MemoryInstallError", operation: "update" });
      }),
    );

    it.effect("reports an unsupported host and never reaches GitHub", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          host: { ...APPLE_SILICON, platform: "linux", arch: "arm64", libc: "gnu" },
        });
        const status = yield* h.installation.status;
        assert.deepInclude(status, { state: "unsupported" });
        assert.deepEqual(status.platform, {
          target: null,
          unsupportedReason:
            "iglo.memory has no build for linux-arm64. Releases cover macOS on Apple silicon and Linux x64 (glibc).",
        });
        const error = yield* h.installation.install.pipe(Effect.flip);
        assert.deepInclude(error, { _tag: "MemoryInstallError", operation: "install" });
        yield* h.scheduledCheck;
        assert.deepEqual(h.requests, []);
        assert.deepEqual(h.patches, []);
      }),
    );

    it.effect("checks for updates only when provider update checks are on", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.publish("0.2.0");
        yield* h.installation.install;
        yield* h.settle;
        h.server.latest = "0.3.0";
        yield* h.publish("0.3.0");
        const requestsBefore = h.requests.length;

        h.setSettings({ enableProviderUpdateChecks: false });
        yield* h.scheduledCheck;
        assert.equal(h.requests.length, requestsBefore);
        assert.deepInclude(yield* h.installation.status, {
          latestVersion: "0.2.0",
          updateAvailable: false,
        });

        // Managed install off: the check does not reach GitHub either.
        h.setSettings({
          enableProviderUpdateChecks: true,
          memory: { ...DEFAULT_SERVER_SETTINGS.memory, managedInstall: false },
        });
        yield* h.scheduledCheck;
        assert.equal(h.requests.length, requestsBefore);
        assert.deepInclude(yield* h.installation.status, {
          version: "0.2.0",
          latestVersion: "0.2.0",
        });

        h.setSettings({ memory: DEFAULT_SERVER_SETTINGS.memory });
        yield* h.scheduledCheck;
        assert.deepInclude(yield* h.installation.status, {
          state: "installed",
          version: "0.3.0",
          updateAvailable: false,
        });
      }),
    );

    it.effect("installs on the scheduled check only while managed install is on", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          settings: { memory: { ...DEFAULT_SERVER_SETTINGS.memory, managedInstall: false } },
        });
        yield* h.publish("0.2.0");
        yield* h.scheduledCheck;
        assert.equal((yield* h.installation.status).state, "notInstalled");
        assert.deepEqual(h.requests, []);

        // Turned on in Settings rather than by `install`: the watcher installs right away.
        h.setSettings({ memory: DEFAULT_SERVER_SETTINGS.memory });
        yield* h.managedInstallTurnedOn;
        assert.deepInclude(yield* h.installation.status, { state: "installed", version: "0.2.0" });
      }),
    );

    it.effect("adopts a release another server already completed instead of replacing it", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const h = yield* makeHarness();
        yield* h.publish("0.2.0");
        // A second server on the same base dir, started before anything was installed.
        const peer = yield* h.start();
        yield* h.installation.install;
        yield* h.settle;
        const marker = `${h.managed}/0.2.0/.peer-marker`;
        yield* fs.writeFileString(marker, "");
        const downloadsBefore = h.requests.filter((request) => request.endsWith(ASSET)).length;

        yield* peer.installation.install;
        const done = yield* peer.installation.changes.pipe(
          Stream.filter((status) => status.state !== "installing"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        assert.deepInclude(done, { state: "installed", version: "0.2.0", lastError: null });
        assert.isTrue(yield* fs.exists(marker));
        assert.equal(
          h.requests.filter((request) => request.endsWith(ASSET)).length,
          downloadsBefore,
        );
        assert.deepEqual(yield* h.readActive, { version: "0.2.0" });
      }),
    );

    it.effect("ends an install whose download connection stalls", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const release = yield* h.publish("0.2.0");
        release.stall = true;
        yield* h.installation.install;
        yield* Deferred.await(h.stalled);
        yield* TestClock.adjust("15 minutes");
        const failed = yield* h.settle;
        assert.deepInclude(failed, { state: "notInstalled", version: null });
        assert.match(failed.lastError ?? "", /timed out/u);

        // The stalled install no longer holds the job, so the next one runs.
        release.stall = false;
        assert.equal((yield* h.installation.install).state, "installing");
        assert.deepInclude(yield* h.settle, { state: "installed", version: "0.2.0" });
      }),
    );

    it.effect("leases nothing while remove is deleting the managed copy", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.publish("0.2.0");
        yield* h.installation.install;
        yield* h.settle;
        // Runs until the delete suspends, holding the job gate.
        const removing = yield* Effect.forkChild(h.installation.remove, { startImmediately: true });
        assert.isNull(yield* h.installation.acquire.pipe(Effect.scoped));
        assert.deepInclude(yield* Fiber.join(removing), { state: "notInstalled" });
      }),
    );

    it.effect("resolves memory.binaryPath, then the managed copy, then PATH", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const h = yield* makeHarness();
        const bin = `${h.root}/bin`;
        yield* fs.makeDirectory(bin);
        for (const name of ["iglo.memory", "custom-memory"]) {
          yield* fs.writeFileString(`${bin}/${name}`, "#!/bin/sh\n");
          yield* fs.chmod(`${bin}/${name}`, 0o755);
        }
        const resolve = (binaryPath: string) =>
          MemoryBinaryResolver.MemoryBinaryResolver.pipe(
            Effect.flatMap((resolver) => resolver.resolve({ binaryPath })),
            Effect.scoped,
            Effect.provide(
              MemoryBinaryResolver.layer.pipe(
                Layer.provide(Layer.succeed(MemoryInstallation.MemoryInstallation, h.installation)),
                Layer.provide(Layer.succeed(HostProcess.Environment, { PATH: bin })),
              ),
            ),
          );

        assert.deepEqual(yield* resolve(""), { source: "path", path: `${bin}/iglo.memory` });
        yield* h.publish("0.2.0");
        yield* h.installation.install;
        yield* h.settle;
        assert.deepEqual(yield* resolve(""), {
          source: "managed",
          path: `${h.managed}/0.2.0/iglo.memory`,
        });
        assert.deepEqual(yield* resolve(`${bin}/custom-memory`), {
          source: "settings",
          path: `${bin}/custom-memory`,
        });
      }),
    );
  },
);

it.each([
  [{ ...APPLE_SILICON }, "darwin-arm64"],
  [{ ...APPLE_SILICON, arch: "x64", rosetta: true }, "darwin-arm64"],
  [{ ...APPLE_SILICON, arch: "x64" }, "iglo.memory has no build for Intel Macs."],
  [
    { ...APPLE_SILICON, platform: "linux", arch: "x64", libc: "gnu", cpuFlags: new Set(["avx2"]) },
    "linux-x64",
  ],
  // Unreadable flags leave it to the staged --version run.
  [{ ...APPLE_SILICON, platform: "linux", arch: "x64", libc: "gnu" }, "linux-x64"],
  [
    {
      ...APPLE_SILICON,
      platform: "linux",
      arch: "x64",
      libc: "gnu",
      cpuFlags: new Set(["sse4_2"]),
    },
    "iglo.memory needs a CPU with AVX2.",
  ],
  [
    { ...APPLE_SILICON, platform: "linux", arch: "x64", libc: "musl", cpuFlags: new Set(["avx2"]) },
    "iglo.memory needs glibc; musl-based Linux such as Alpine is not supported.",
  ],
  [
    { ...APPLE_SILICON, platform: "win32", arch: "x64" },
    "iglo.memory has no build for win32-x64. Releases cover macOS on Apple silicon and Linux x64 (glibc).",
  ],
] satisfies ReadonlyArray<readonly [MemoryInstallation.MemoryHostFacts, string]>)(
  "picks the release build for %j: %s",
  (host, expected) => {
    const { target, unsupportedReason } = MemoryInstallation.memoryReleaseTarget(host);
    assert.equal(target ?? unsupportedReason, expected);
  },
);
