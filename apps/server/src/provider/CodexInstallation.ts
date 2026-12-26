import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProviderCompatibilityAdvisory } from "@t3tools/contracts/server";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { withVendorCliInstallPath } from "@t3tools/provider-core/server/instanceEnvironment";
import { vendorCliInstallCommand } from "@t3tools/shared/vendorCliInstall";
import * as ServerConfig from "../config.ts";
import {
  isLauncherExecutable,
  localBinaryFingerprint,
  makeLocalBinaryProbeCache,
} from "./localBinaryProbe.ts";
import * as ModelManifest from "./ModelManifest.ts";

const DRIVER = ProviderDriverKind.make("codex");
const Version = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u));
const ActiveRelease = Schema.Struct({ version: Version });
const InstalledRelease = Schema.Struct({ version: Version });
const decodeNpmCodexPackage = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ name: Schema.Literal("@openai/codex"), version: Schema.String }),
  ),
);

export class CodexInstallationError extends Schema.TaggedError<CodexInstallationError>()(
  "CodexInstallationError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.detail;
  }
}
const isCodexInstallationError = Schema.is(CodexInstallationError);

export interface CodexExecutable {
  readonly executablePath: string;
  /** `managed` is a copy an earlier iglo.code release downloaded; it runs read-only. */
  readonly source: "managed" | "local";
  readonly version: string;
  readonly managedVersionDirectory: string | null;
}

interface CodexInstallationService {
  /** Where earlier releases kept their own Codex. Read only, never written or removed. */
  readonly managedDirectory: string;
  readonly resolve: () => Effect.Effect<CodexExecutable, CodexInstallationError>;
  readonly acquire: () => Effect.Effect<CodexExecutable, CodexInstallationError, Scope.Scope>;
  readonly compatibility: (
    version: string,
  ) => Effect.Effect<ServerProviderCompatibilityAdvisory | undefined>;
}

export class CodexInstallation extends Context.Service<
  CodexInstallation,
  CodexInstallationService
>()("t3/provider/CodexInstallation") {
  static readonly layer = Layer.effect(
    CodexInstallation,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return yield* makeCodexInstallation({ baseDir: config.baseDir });
    }),
  );
}

export interface CodexInstallationOptions {
  readonly baseDir: string;
}

const installationError = (operation: string, detail: string, cause?: unknown) =>
  new CodexInstallationError({ operation, detail, ...(cause === undefined ? {} : { cause }) });

/** Finds the Codex CLI installed on this device. iglo.code never installs or updates it itself. */
export const makeCodexInstallation = Effect.fn("makeCodexInstallation")(function* (
  options: CodexInstallationOptions,
) {
  const manifestService = yield* ModelManifest.ModelManifest;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  // Spawns extend process.env, so only an env with the AppImage keys set to undefined removes them.
  const appImageFreeEnv = stripAppImageRuntimeEnv(environment);
  const spawnEnv = appImageFreeEnv === environment ? {} : { env: appImageFreeEnv, extendEnv: true };
  const managedDirectory = path.join(options.baseDir, "tools", "codex");
  const localProbePath = path.join(options.baseDir, "caches", "codex-local-probe.json");
  const executableName = platform === "win32" ? "codex.exe" : "codex";
  const installCommand = vendorCliInstallCommand(
    "codex",
    platform === "win32" ? "windows" : platform === "darwin" ? "darwin" : "linux",
  );

  const compatibility = Effect.fn("CodexInstallation.compatibility")(function* (version: string) {
    return ModelManifest.providerCompatibility(yield* manifestService.current, DRIVER, version);
  });
  const isSupported = (version: string) =>
    compatibility(version).pipe(Effect.map((advisory) => advisory?.status === "supported"));

  const readRecord = Effect.fn("CodexInstallation.readRecord")(
    function* <A>(file: string, schema: Schema.Codec<A>) {
      const info = yield* fs.stat(file);
      if (info.type !== "File" || Number(info.size) > 8192) return null;
      return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(
        yield* fs.readFileString(file),
      );
    },
    Effect.orElseSucceed(() => null),
  );

  /** The Codex an earlier release installed, if one is still on disk. Never repaired or updated. */
  const resolveLegacyManaged = Effect.gen(function* () {
    const active = yield* readRecord(path.join(managedDirectory, "active.json"), ActiveRelease);
    if (active === null) return null;
    const directory = path.join(managedDirectory, active.version);
    const record = yield* readRecord(
      path.join(directory, ".install-complete.json"),
      InstalledRelease,
    );
    if (record?.version !== active.version) return null;
    const executablePath = path.join(directory, "bin", executableName);
    const info = yield* fs.stat(executablePath).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") return null;
    if (!(yield* isSupported(active.version))) return null;
    return {
      executablePath,
      source: "managed",
      version: active.version,
      managedVersionDirectory: directory,
    } satisfies CodexExecutable;
  });

  const hasLegacyCopy = fs
    .exists(path.join(managedDirectory, "active.json"))
    .pipe(Effect.orElseSucceed(() => false));

  const runCommand = Effect.fn("CodexInstallation.runCommand")(function* (
    command: string,
    args: ReadonlyArray<string>,
  ) {
    const resolved = yield* resolveSpawnCommand(command, args).pipe(
      Effect.provideService(HostProcess.Platform, platform),
    );
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, { ...spawnEnv, shell: resolved.shell }),
    );
    const [output, , exitCode] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.runDrain),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0) {
      return yield* installationError("verify", `${command} ${args.join(" ")} failed.`);
    }
    return output;
  }, Effect.scoped);

  // Native Codex needs its adjacent host; launchers resolve their own payloads.
  const localKind = Effect.fn("CodexInstallation.localKind")(
    function* (realExecutablePath: string) {
      if (yield* isLauncherExecutable({ realExecutablePath, platform, fs, path })) {
        return "launcher";
      }
      const info = yield* fs.stat(
        path.join(
          path.dirname(realExecutablePath),
          `codex-code-mode-host${platform === "win32" ? ".exe" : ""}`,
        ),
      );
      return info.type === "File" &&
        Number(info.size) > 0 &&
        (platform === "win32" || (info.mode & 0o111) !== 0)
        ? "native"
        : null;
    },
    Effect.orElseSucceed(() => null),
  );
  // npm's shim (Windows) or bin symlink (POSIX) stays the same across upgrades; its package does not.
  const npmCodexVersion = Effect.fn("CodexInstallation.npmCodexVersion")(function* (
    executablePath: string,
    realExecutablePath: string,
  ) {
    for (const manifest of [
      path.join(path.dirname(executablePath), "node_modules", "@openai", "codex", "package.json"),
      path.join(path.dirname(realExecutablePath), "..", "package.json"),
    ]) {
      const pkg = yield* fs
        .readFileString(manifest)
        .pipe(Effect.flatMap(decodeNpmCodexPackage), Effect.option);
      if (Option.isSome(pkg)) return pkg.value.version;
    }
    return null;
  });
  // A failed or timed-out check can be temporary, so it is retried instead of cached until restart.
  const localProbeCache = makeLocalBinaryProbeCache({
    probePath: localProbePath,
    fs,
    path,
    shouldRetry: (version) => version === null,
  });
  const resolveLocal = Effect.fn("CodexInstallation.resolveLocal")(
    function* () {
      const env = yield* withVendorCliInstallPath(environment).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.HomeDirectory, home),
      );
      const executablePath = yield* resolveCommandPath("codex", { env }).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      if (executablePath === null) return null;
      // Keep launcher symlinks intact: version-manager shims dispatch by their invoked name.
      const realExecutablePath = yield* fs.realPath(executablePath);
      const kind = yield* localKind(realExecutablePath);
      if (kind === null) return null;
      // A launcher's own file cannot show a Codex switch, so only a native binary or npm's package persists.
      const npmVersion =
        kind === "launcher" ? yield* npmCodexVersion(executablePath, realExecutablePath) : null;
      const persists = kind === "native" || npmVersion !== null;
      const info = yield* fs.stat(executablePath);
      const fingerprint = localBinaryFingerprint({ realExecutablePath, info, extra: npmVersion });
      const version = yield* localProbeCache.probe({
        executablePath,
        fingerprint,
        persists,
        run: Effect.gen(function* () {
          const output = yield* runCommand(executablePath, ["--version"]);
          const parsed = /^codex-cli (\d+\.\d+\.\d+)$/u.exec(output.trim())?.[1];
          if (!parsed) return null;
          yield* runCommand(executablePath, ["app-server", "--help"]);
          return parsed;
        }).pipe(
          Effect.timeout("5 seconds"),
          Effect.orElseSucceed(() => null),
        ),
      });
      if (!version) return null;
      const advisory = yield* compatibility(version);
      if (advisory?.status !== "supported") {
        return yield* installationError(
          "resolve",
          advisory?.message ??
            `Codex ${version} at ${executablePath} does not work with this iglo.code release. Update it on this device, then recheck.`,
        );
      }
      return {
        executablePath,
        source: "local",
        version,
        managedVersionDirectory: null,
      } satisfies CodexExecutable;
    },
    Effect.catchIf(
      (cause) => !isCodexInstallationError(cause),
      () => Effect.succeed(null),
    ),
  );

  const resolve = Effect.fn("CodexInstallation.resolve")(function* () {
    // An unsupported device Codex fails here with "update it on this device", not the old copy.
    const local = yield* resolveLocal();
    if (local !== null) return local;
    const legacy = yield* resolveLegacyManaged;
    if (legacy !== null) return legacy;
    if (yield* hasLegacyCopy) {
      return yield* installationError(
        "resolve",
        `The Codex copy an earlier iglo.code release installed no longer works with this release, and iglo.code no longer updates it. Install Codex on this device with \`${installCommand}\`, then recheck.`,
      );
    }
    return yield* installationError(
      "resolve",
      `Codex is not installed on this device. Install it with \`${installCommand}\`, then recheck.`,
    );
  });

  return CodexInstallation.of({
    managedDirectory,
    resolve,
    acquire: resolve,
    compatibility,
  });
});
