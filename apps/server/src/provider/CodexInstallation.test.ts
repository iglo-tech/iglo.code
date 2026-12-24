import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import * as ModelManifest from "./ModelManifest.ts";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as CodexInstallation from "./CodexInstallation.ts";

const makeHarness = Effect.fn("test.makeCodexInstallation")(function* (
  input: {
    manifestCurrent?: Effect.Effect<ModelManifest.ModelManifestData>;
    baseDir?: string;
    local?: { version: string; appServerFails?: boolean; versionFails?: boolean };
    spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
    environment?: NodeJS.ProcessEnv;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const baseDir =
    input.baseDir ?? (yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-install-test-" }));
  const localDirectory = `${baseDir}/local`;
  const localBinaryPath = `${localDirectory}/codex`;
  const probeLog = `${baseDir}/local-probes.txt`;
  // A restarted harness on the same baseDir keeps the existing binary, and with it its fingerprint.
  if (input.local && !(yield* fs.exists(localBinaryPath))) {
    yield* fs.makeDirectory(localDirectory, { recursive: true });
    yield* fs.writeFileString(
      localBinaryPath,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${probeLog}'\ncase "$1" in\n--version) ${input.local.versionFails ? "exit 1" : `printf '%s\\n' 'codex-cli ${input.local.version}'`};;\napp-server) exit ${input.local.appServerFails ? "1" : "0"};;\nesac\n`,
      { mode: 0o755 },
    );
  }
  const spawner = input.spawner ?? (yield* ChildProcessSpawner.ChildProcessSpawner);
  const installation = yield* CodexInstallation.makeCodexInstallation({ baseDir }).pipe(
    Effect.provideService(ModelManifest.ModelManifest, {
      current: input.manifestCurrent ?? Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      refresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      forceRefresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      refreshOnDemand: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      refreshInBackground: Effect.void,
    }),
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(HostProcess.HomeDirectory, baseDir),
    Effect.provideService(HostProcess.Environment, {
      PATH: input.local ? localDirectory : "",
      ...input.environment,
    }),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );
  /** The layout an earlier release left in tools/codex. */
  const writeLegacyCopy = Effect.fn("test.writeLegacyCodex")(function* (version: string) {
    const directory = `${installation.managedDirectory}/${version}`;
    yield* fs.makeDirectory(`${directory}/bin`, { recursive: true });
    yield* fs.writeFileString(`${directory}/bin/codex`, "#!/bin/sh\n", { mode: 0o755 });
    yield* fs.writeFileString(`${directory}/.install-complete.json`, JSON.stringify({ version }));
    yield* fs.writeFileString(
      `${installation.managedDirectory}/active.json`,
      JSON.stringify({ version }),
    );
    return `${directory}/bin/codex`;
  });
  return { installation, fs, baseDir, localBinaryPath, probeLog, writeLegacyCopy };
});

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

it.effect.each(["0.156.0"])(
  "links installed Codex %s ahead of an earlier release's copy",
  (version) =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ local: { version } });
      yield* h.writeLegacyCopy("0.156.1");
      expect(yield* h.installation.resolve()).toMatchObject({
        source: "local",
        executablePath: h.localBinaryPath,
        managedVersionDirectory: null,
        version,
      });
      yield* h.installation.acquire().pipe(Effect.scoped);
      expect((yield* h.fs.readFileString(h.probeLog)).trim().split("\n")).toEqual([
        "--version",
        "app-server --help",
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
it.effect("probes an installed Codex without the server's AppImage runtime", () =>
  Effect.gen(function* () {
    const nodeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const probeEnvs: Array<ChildProcess.CommandOptions["env"]> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      if (command._tag === "StandardCommand") probeEnvs.push(command.options.env);
      return nodeSpawner.spawn(command);
    });
    const appDir = "/tmp/.mount_T3-CodXXXX";
    const h = yield* makeHarness({
      local: { version: "0.156.1" },
      spawner,
      environment: { APPIMAGE: "/home/ada/T3-Code.AppImage", APPDIR: appDir },
    });
    expect((yield* h.installation.resolve()).source).toBe("local");
    expect(probeEnvs).toHaveLength(2);
    // The spawn extends process.env, so only an explicit undefined keeps these out of the child.
    for (const env of probeEnvs) {
      expect(env).toHaveProperty("APPIMAGE", undefined);
      expect(env).toHaveProperty("APPDIR", undefined);
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
it.effect("refuses an installed Codex this release cannot run instead of using an old copy", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness({ local: { version: "0.155.9" } });
    yield* h.writeLegacyCopy("0.156.1");
    // The device CLI is what the user installed, so its advisory wins over the old copy.
    expect((yield* Effect.flip(h.installation.resolve())).operation).toBe("resolve");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect.each([{ appServerFails: true }, { versionFails: true }])(
  "falls back to an earlier release's copy, read-only, when the device CLI does not start: %j",
  (failure) =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ local: { version: "0.156.1", ...failure } });
      const legacy = yield* h.writeLegacyCopy("0.156.1");
      const before = yield* h.fs.readDirectory(h.installation.managedDirectory, {
        recursive: true,
      });
      expect(yield* h.installation.resolve()).toMatchObject({
        source: "managed",
        executablePath: legacy,
        version: "0.156.1",
      });
      expect(
        yield* h.fs.readDirectory(h.installation.managedDirectory, { recursive: true }),
      ).toEqual(before);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("names the official installer when Codex is not installed", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    expect((yield* Effect.flip(h.installation.resolve())).detail).toBe(
      "Codex is not installed on this device. Install it with `curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh`, then recheck.",
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

const compileNative = Effect.fn("test.compileNative")(function* (
  executablePath: string,
  source: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const compiler = yield* spawner.spawn(
    ChildProcess.make("cc", ["-x", "c", "-", "-o", executablePath], {
      stdin: Stream.make(new TextEncoder().encode(source)),
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  expect(yield* compiler.exitCode).toBe(0);
}, Effect.scoped);

it.effect("recognizes an installed Codex after a temporary local probe failure clears", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-probe-retry-" });
    const packageDirectory = `${baseDir}/npm/lib/node_modules/@openai/codex`;
    const payload = `${packageDirectory}/bin/codex.js`;
    const unavailable = `${baseDir}/unavailable`;
    yield* fs.makeDirectory(`${packageDirectory}/bin`, { recursive: true });
    yield* fs.makeDirectory(`${baseDir}/local`);
    yield* fs.writeFileString(
      `${packageDirectory}/package.json`,
      JSON.stringify({ name: "@openai/codex", version: "0.156.1" }),
    );
    yield* fs.writeFileString(unavailable, "");
    yield* fs.writeFileString(
      payload,
      `#!/bin/sh\n[ -f '${unavailable}' ] && exit 1\ncase "$1" in --version) printf 'codex-cli 0.156.1\\n';; esac\n`,
      { mode: 0o755 },
    );
    yield* fs.symlink(payload, `${baseDir}/local/codex`);
    const h = yield* makeHarness({ baseDir, local: { version: "0.156.1" } });
    expect(Option.isNone(yield* h.installation.resolve().pipe(Effect.option))).toBe(true);

    yield* fs.remove(unavailable);
    yield* TestClock.adjust("10 minutes");
    const recovered = yield* h.installation.resolve().pipe(Effect.option);
    expect(Option.getOrNull(recovered)).toMatchObject({
      source: "local",
      executablePath: h.localBinaryPath,
      version: "0.156.1",
    });
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect.each([{ layout: "npm bin symlink", persists: true }])(
  "re-probes a $layout Codex after a restart only when its payload can change",
  ({ layout, persists }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-install-test-" });
      const packageDirectory =
        layout === "npm shim"
          ? `${baseDir}/local/node_modules/@openai/codex`
          : `${baseDir}/npm/lib/node_modules/@openai/codex`;
      const payload =
        layout === "wrapper script" ? `${baseDir}/payload` : `${packageDirectory}/bin/codex.js`;
      const install = Effect.fn("test.installPayload")(function* (version: string) {
        yield* fs.makeDirectory(`${packageDirectory}/bin`, { recursive: true });
        if (layout !== "wrapper script")
          yield* fs.writeFileString(
            `${packageDirectory}/package.json`,
            JSON.stringify({ name: "@openai/codex", version }),
          );
        yield* fs.writeFileString(
          payload,
          `#!/bin/sh\nprintf '%s\\n' "$*" >> '${baseDir}/local-probes.txt'\ncase "$1" in --version) printf 'codex-cli ${version}\\n';; esac\n`,
          { mode: 0o755 },
        );
      });
      yield* install("0.156.1");
      yield* fs.makeDirectory(`${baseDir}/local`, { recursive: true });
      if (layout === "npm bin symlink") yield* fs.symlink(payload, `${baseDir}/local/codex`);
      else
        yield* fs.writeFileString(`${baseDir}/local/codex`, `#!/bin/sh\nexec '${payload}' "$@"\n`, {
          mode: 0o755,
        });
      const first = yield* makeHarness({ baseDir, local: { version: "0.156.1" } });
      expect((yield* first.installation.resolve()).source).toBe("local");
      const restarted = yield* makeHarness({ baseDir, local: { version: "0.156.1" } });
      expect((yield* restarted.installation.resolve()).source).toBe("local");
      expect((yield* fs.readFileString(first.probeLog)).trim().split("\n")).toHaveLength(
        persists ? 2 : 4,
      );
      yield* install("0.128.9");
      const upgraded = yield* makeHarness({ baseDir, local: { version: "0.156.1" } });
      expect(Option.isNone(yield* upgraded.installation.resolve().pipe(Effect.option))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("rechecks compatibility after the local executable is replaced", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness({ local: { version: "0.156.1" } });
    expect((yield* h.installation.resolve()).source).toBe("local");
    yield* h.fs.remove(h.localBinaryPath);
    yield* h.fs.writeFileString(h.localBinaryPath, "#!/bin/sh\nprintf 'codex-cli 0.128.9\\n'\n", {
      mode: 0o755,
    });
    expect(Option.isNone(yield* h.installation.resolve().pipe(Effect.option))).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("rechecks a cached local executable when the shared manifest policy changes", () =>
  Effect.gen(function* () {
    let manifest = ModelManifest.BUNDLED_MODEL_MANIFEST;
    const h = yield* makeHarness({
      local: { version: "0.156.0" },
      manifestCurrent: Effect.sync(() => manifest),
    });
    expect((yield* h.installation.resolve()).source).toBe("local");
    manifest = {
      ...manifest,
      compatibility: [
        {
          driver: "codex",
          t3CodeRange: ">=0.0.42",
          ranges: [
            { range: ">=0.156.1", status: "supported" },
            { range: "<0.156.1", status: "broken" },
          ],
        },
      ],
    };
    expect(Option.isNone(yield* h.installation.resolve().pipe(Effect.option))).toBe(true);
    expect((yield* h.fs.readFileString(h.probeLog)).trim().split("\n")).toEqual([
      "--version",
      "app-server --help",
    ]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect.each([{ kind: "script", name: "volta-shim" }])(
  "preserves the invoked name of $kind $name launcher symlinks",
  ({ kind, name }) =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ local: { version: "0.156.1" } });
      const launcher = `${h.baseDir}/${name}`;
      if (kind === "native") {
        const payload = `${h.baseDir}/codex.js`;
        yield* h.fs.rename(h.localBinaryPath, payload);
        yield* compileNative(
          launcher,
          `#include <string.h>
#include <unistd.h>
int main(int argc, char **argv) {
  const char *name = strrchr(argv[0], '/');
  if (strcmp(name ? name + 1 : argv[0], "codex") != 0) return 1;
  execv(${JSON.stringify(payload)}, argv);
  return 1;
}
`,
        );
      } else {
        yield* h.fs.writeFileString(
          launcher,
          '#!/bin/sh\ncase "$0" in */codex) ;; *) exit 1;; esac\ncase "$1" in --version) printf "codex-cli 0.156.1\\n";; app-server) exit 0;; esac\n',
          { mode: 0o755 },
        );
        yield* h.fs.remove(h.localBinaryPath);
      }
      yield* h.fs.symlink(launcher, h.localBinaryPath);
      expect((yield* h.installation.resolve()).executablePath).toBe(h.localBinaryPath);
      expect(yield* h.fs.exists(`${h.baseDir}/caches/codex-local-probe.json`)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
