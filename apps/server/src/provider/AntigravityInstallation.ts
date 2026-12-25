import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { vendorCliInstallCommand } from "@t3tools/shared/vendorCliInstall";
import * as ModelManifest from "./ModelManifest.ts";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProviderCompatibilityAdvisory } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ANTIGRAVITY_CLI_MANIFEST_BASE,
  antigravityCliTarget,
  parseAntigravityCliRelease,
} from "./antigravityCliRelease.ts";

const DRIVER = ProviderDriverKind.make("antigravity");
const UPDATE_CHECK_INTERVAL = 60 * 60 * 1000;
const RECORD_MAX_BYTES = 8 * 1024;
const RELEASE_RECORD = ".install-complete.json";
const PROBE_MAX_OUTPUT_BYTES = 4 * 1024;

const ActiveRelease = Schema.Struct({
  releaseId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});
const InstalledRelease = Schema.Struct({
  version: Schema.String,
  executable: Schema.Struct({ name: Schema.String }),
});

export class AntigravityInstallationError extends Schema.TaggedError<AntigravityInstallationError>()(
  "AntigravityInstallationError",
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

export interface AntigravityExecutable {
  readonly executablePath: string;
  /** `managed` is a copy an earlier iglo.code release downloaded; it runs read-only. */
  readonly source: "override" | "managed" | "path";
  readonly version: string | null;
  readonly managedVersionDirectory: string | null;
}

interface AntigravityInstallationService {
  /** Where earlier releases kept their own runtime. Read only, never written or removed. */
  readonly managedDirectory: string;
  readonly resolve: (
    binaryPath?: string,
    environment?: NodeJS.ProcessEnv,
  ) => Effect.Effect<AntigravityExecutable, AntigravityInstallationError>;
  readonly acquire: (
    binaryPath?: string,
    environment?: NodeJS.ProcessEnv,
  ) => Effect.Effect<AntigravityExecutable, AntigravityInstallationError, Scope.Scope>;
  readonly compatibility: (
    version: string,
  ) => Effect.Effect<ServerProviderCompatibilityAdvisory | undefined>;
  /** Google's current CLI release, for version advisories. */
  readonly latestVersion: Effect.Effect<string | null>;
  readonly latestVersionChanges: Stream.Stream<string | null>;
  readonly checkForUpdate: Effect.Effect<void>;
  readonly fetchChannelVersion: Effect.Effect<string | null>;
  readonly invalidateUpdateCheck: Effect.Effect<void>;
}

export class AntigravityInstallation extends Context.Service<
  AntigravityInstallation,
  AntigravityInstallationService
>()("t3/provider/AntigravityInstallation") {
  static readonly layer = Layer.effect(
    AntigravityInstallation,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const settings = yield* ServerSettings.ServerSettingsService;
      return yield* makeAntigravityInstallation({
        baseDir: config.baseDir,
        updateChecksEnabled: settings.getSettings.pipe(
          Effect.map((value) => value.enableProviderUpdateChecks),
          Effect.orElseSucceed(() => false),
        ),
      });
    }),
  );
}

export interface AntigravityInstallationOptions {
  readonly baseDir: string;
  /** Google's latest CLI version; tests set it instead of fetching the manifest. */
  readonly latestVersion?: string | null;
  readonly updateChecksEnabled?: Effect.Effect<boolean>;
}

const installationError = (operation: string, detail: string, cause?: unknown) =>
  new AntigravityInstallationError({
    operation,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

function isAntigravityCli(...candidates: ReadonlyArray<string>) {
  return candidates.some((candidate) =>
    /^(?:agy|antigravity)(?:\.(?:exe|cmd|bat))?$/iu.test(candidate.split(/[\\/]/u).at(-1) ?? ""),
  );
}

export function parseAntigravityCliVersion(output: string): string | null {
  const match = /(?:^|\s|v|agy_acp_server_)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*$/u.exec(
    output.trim(),
  );
  return match?.[1] ?? null;
}

export const makeAntigravityInstallation = Effect.fn("AntigravityInstallation.make")(function* (
  options: AntigravityInstallationOptions,
) {
  const manifestService = yield* ModelManifest.ModelManifest;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const managedDirectory = path.join(
    options.baseDir,
    "tools",
    "antigravity-acp",
    `${platform}-${arch}`,
  );
  const latest = yield* SubscriptionRef.make<string | null>(options.latestVersion ?? null);
  const installCommand = vendorCliInstallCommand(
    "antigravity",
    platform === "win32" ? "windows" : platform === "darwin" ? "darwin" : "linux",
  );
  const versionProbes = new Map<string, string | null>();
  let lastUpdateCheck: number | undefined;

  const compatibility = Effect.fn("AntigravityInstallation.compatibility")(function* (
    version: string,
  ) {
    return ModelManifest.providerCompatibility(yield* manifestService.current, DRIVER, version);
  });

  const executableFile = Effect.fn("AntigravityInstallation.executableFile")(function* (
    filePath: string,
  ) {
    const info = yield* fs.stat(filePath).pipe(Effect.option);
    return (
      Option.isSome(info) &&
      info.value.type === "File" &&
      (platform === "win32" || (info.value.mode & 0o111) !== 0)
    );
  });

  const readRecord = Effect.fn("AntigravityInstallation.readRecord")(
    function* <A>(filePath: string, schema: Schema.Codec<A>) {
      const info = yield* fs.stat(filePath);
      if (info.type !== "File" || Number(info.size) > RECORD_MAX_BYTES) return null;
      return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(
        yield* fs.readFileString(filePath),
      );
    },
    Effect.orElseSucceed(() => null),
  );

  /** The runtime an earlier release installed, if one is still on disk. Never repaired or updated. */
  const resolveLegacyManaged = Effect.gen(function* () {
    const active = yield* readRecord(path.join(managedDirectory, "active.json"), ActiveRelease);
    if (active === null) return null;
    const directory = path.join(managedDirectory, "versions", active.releaseId);
    const record = yield* readRecord(path.join(directory, RELEASE_RECORD), InstalledRelease);
    if (record === null || !isAntigravityCli(record.executable.name)) return null;
    const executablePath = path.join(directory, record.executable.name);
    if (!(yield* executableFile(executablePath))) return null;
    return {
      executablePath,
      source: "managed",
      version: record.version.trim() || null,
      managedVersionDirectory: directory,
    } satisfies AntigravityExecutable;
  });

  // A fast `--version` read; the ACP handshake still checks the version a session runs.
  const probeVersion = Effect.fn("AntigravityInstallation.probeVersion")(function* (
    executablePath: string,
    realPath: string,
    processEnvironment: NodeJS.ProcessEnv,
  ) {
    const info = yield* fs.stat(realPath).pipe(Effect.option);
    const key = `${realPath}\0${Option.match(info, {
      onNone: () => "",
      onSome: (value) => `${Option.getOrElse(value.mtime, () => 0)}:${value.size}`,
    })}`;
    if (versionProbes.has(key)) return versionProbes.get(key) ?? null;
    const spawnEnv: Record<string, string> = {};
    for (const [name, value] of Object.entries(processEnvironment)) {
      if (value !== undefined) spawnEnv[name] = value;
    }
    spawnEnv.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
    const output = yield* Effect.gen(function* () {
      const resolved = yield* resolveSpawnCommand(executablePath, ["--version"], {
        env: spawnEnv,
      }).pipe(Effect.provideService(HostProcess.Platform, platform));
      const child = yield* spawner.spawn(
        ChildProcess.make(resolved.command, resolved.args, {
          env: spawnEnv,
          extendEnv: false,
          shell: resolved.shell,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
          forceKillAfter: "1 second",
        }),
      );
      const [text, exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: PROBE_MAX_OUTPUT_BYTES }),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return exitCode === 0 && !text.truncated ? text.text : null;
    }).pipe(
      Effect.scoped,
      Effect.timeoutOption("5 seconds"),
      Effect.map(Option.getOrNull),
      Effect.catchDefect(() => Effect.succeed(null)),
      Effect.orElseSucceed(() => null),
    );
    const version = output === null ? null : parseAntigravityCliVersion(output);
    // Only a definite answer is kept; a slow cold start is asked again on the next check.
    if (version !== null) versionProbes.set(key, version);
    return version;
  });

  const commandPath = (command: string, env: NodeJS.ProcessEnv) =>
    resolveCommandPath(command, { env }).pipe(
      Effect.map((resolved) => (resolved === null ? null : path.resolve(resolved))),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const resolveDevice = Effect.fn("AntigravityInstallation.resolveDevice")(function* (
    command: string,
    source: "override" | "path",
    processEnvironment: NodeJS.ProcessEnv,
  ) {
    const candidate = yield* commandPath(command, processEnvironment);
    if (candidate === null || !(yield* executableFile(candidate))) return null;
    const realPath = yield* fs.realPath(candidate).pipe(Effect.orElseSucceed(() => candidate));
    // Keep a shim or launcher symlink as is: version managers dispatch by the invoked name.
    if (source === "path" && !isAntigravityCli(candidate, realPath)) return null;
    return {
      executablePath: candidate,
      source,
      version: yield* probeVersion(candidate, realPath, processEnvironment),
      managedVersionDirectory: null,
    } satisfies AntigravityExecutable;
  });

  const resolve: AntigravityInstallationService["resolve"] = Effect.fn(
    "AntigravityInstallation.resolve",
  )(function* (binaryPath?: string, processEnvironment = environment) {
    const override = expandHomePath(binaryPath?.trim() ?? "", yield* HostProcess.HomeDirectory);
    if (override) {
      const executable = yield* resolveDevice(override, "override", processEnvironment);
      if (executable !== null) return executable;
      return yield* installationError(
        "resolve",
        `No Antigravity CLI at ${override}. Install it on this device with \`${installCommand}\`, or fix Command in its settings, then recheck.`,
      );
    }
    const fromPath =
      (yield* resolveDevice("agy", "path", processEnvironment)) ??
      (yield* resolveDevice("antigravity", "path", processEnvironment));
    if (fromPath !== null) return fromPath;
    const legacy = yield* resolveLegacyManaged;
    if (legacy !== null) return legacy;
    return yield* installationError(
      "resolve",
      `Antigravity CLI (agy) is not installed on this device. Install it with \`${installCommand}\`, then recheck.`,
    );
  });

  const refreshLatest = Effect.fn("AntigravityInstallation.refreshLatest")(function* (
    explicit: boolean,
  ) {
    if (options.latestVersion !== undefined) return options.latestVersion;
    if (!explicit && !(yield* options.updateChecksEnabled ?? Effect.succeed(true))) {
      return yield* SubscriptionRef.get(latest);
    }
    const now = yield* Clock.currentTimeMillis;
    if (
      !explicit &&
      lastUpdateCheck !== undefined &&
      now - lastUpdateCheck < UPDATE_CHECK_INTERVAL
    ) {
      return yield* SubscriptionRef.get(latest);
    }
    lastUpdateCheck = now;
    const musl =
      platform === "linux" &&
      (yield* fs.exists(
        arch === "arm64" ? "/lib/libc.musl-aarch64.so.1" : "/lib/libc.musl-x86_64.so.1",
      ));
    const target = antigravityCliTarget(platform, arch, musl);
    if (target === null) return null;
    const release = yield* http.get(`${ANTIGRAVITY_CLI_MANIFEST_BASE}/${target}.json`).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.map((json) => parseAntigravityCliRelease(json, platform, arch, musl)),
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => null),
    );
    if (release === null) return yield* SubscriptionRef.get(latest);
    const status = (yield* compatibility(release.version))?.status;
    const version = status === "broken" || status === "unsupported" ? null : release.version;
    yield* SubscriptionRef.set(latest, version);
    return release.version;
  });

  return AntigravityInstallation.of({
    managedDirectory,
    resolve,
    acquire: resolve,
    compatibility,
    latestVersion: SubscriptionRef.get(latest),
    latestVersionChanges: SubscriptionRef.changes(latest),
    checkForUpdate: refreshLatest(false).pipe(Effect.asVoid, Effect.ignore),
    fetchChannelVersion: refreshLatest(true).pipe(Effect.orElseSucceed(() => null)),
    invalidateUpdateCheck: Effect.sync(() => {
      lastUpdateCheck = undefined;
    }),
  });
});
