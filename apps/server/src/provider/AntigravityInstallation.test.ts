import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { expect, it, describe } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";

import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as ModelManifest from "./ModelManifest.ts";

const INSTALL_COMMAND = "curl -fsSL https://antigravity.google/cli/install.sh | bash";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  ModelManifest.layerTest,
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("Resolution must not fetch anything.")),
  ),
);

const makeHarness = Effect.fn("test.makeAntigravityInstallation")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-device-" });
  const bin = path.join(root, "bin");
  yield* fs.makeDirectory(bin);
  const installation = yield* AntigravityInstallation.makeAntigravityInstallation({
    baseDir: root,
    latestVersion: null,
  }).pipe(
    Effect.provideService(HostProcess.Environment, { PATH: bin }),
    Effect.provideService(HostProcess.HomeDirectory, root),
  );
  const writeCli = (file: string, version: string) =>
    fs
      .writeFileString(file, `#!/bin/sh\necho "agy ${version}"\n`)
      .pipe(Effect.andThen(fs.chmod(file, 0o755)));
  // The layout an earlier release left: active.json naming a version folder with its record.
  const writeLegacyCopy = Effect.fn("test.writeLegacyCopy")(function* (version: string) {
    const releaseId = "a".repeat(64);
    const directory = path.join(installation.managedDirectory, "versions", releaseId);
    yield* fs.makeDirectory(directory, { recursive: true });
    yield* writeCli(path.join(directory, "antigravity"), version);
    yield* fs.writeFileString(
      path.join(directory, ".install-complete.json"),
      JSON.stringify({ releaseId, version, executable: { name: "antigravity" } }),
    );
    yield* fs.writeFileString(
      path.join(installation.managedDirectory, "active.json"),
      JSON.stringify({ releaseId }),
    );
    return path.join(directory, "antigravity");
  });
  return { fs, path, root, bin, installation, writeCli, writeLegacyCopy };
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("AntigravityInstallation", () => {
  it.effect("links the device's agy on PATH and reads its version", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.writeLegacyCopy("1.5.3");
      const agy = h.path.join(h.bin, "agy");
      yield* h.writeCli(agy, "1.6.1");
      expect(yield* h.installation.resolve()).toEqual({
        executablePath: agy,
        source: "path",
        version: "1.6.1",
        managedVersionDirectory: null,
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("runs an earlier release's copy read-only when agy is not installed", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const legacy = yield* h.writeLegacyCopy("1.5.3");
      const before = yield* h.fs.readDirectory(h.installation.managedDirectory, {
        recursive: true,
      });
      expect(yield* h.installation.resolve()).toMatchObject({
        executablePath: legacy,
        source: "managed",
        version: "1.5.3",
      });
      expect(
        yield* h.fs.readDirectory(h.installation.managedDirectory, { recursive: true }),
      ).toEqual(before);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("names the official installer when nothing is installed or Binary path is wrong", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const missing = yield* Effect.flip(h.installation.resolve());
      expect(missing.detail).toBe(
        `Antigravity CLI (agy) is not installed on this device. Install it with \`${INSTALL_COMMAND}\`, then recheck.`,
      );
      yield* h.writeLegacyCopy("1.5.3");
      const custom = h.path.join(h.root, "custom", "agy");
      const wrongPath = yield* Effect.flip(h.installation.resolve(custom));
      expect(wrongPath.detail).toContain(`No Antigravity CLI at ${custom}`);
      expect(wrongPath.detail).toContain(INSTALL_COMMAND);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("parses the version formats agy prints", () =>
    Effect.sync(() => {
      expect(AntigravityInstallation.parseAntigravityCliVersion("agy 1.6.1\n")).toBe("1.6.1");
      expect(AntigravityInstallation.parseAntigravityCliVersion("v1.6.1-beta.2")).toBe(
        "1.6.1-beta.2",
      );
      expect(AntigravityInstallation.parseAntigravityCliVersion("agy_acp_server_1.5.3")).toBe(
        "1.5.3",
      );
      expect(AntigravityInstallation.parseAntigravityCliVersion("unknown")).toBeNull();
    }),
  );
});
