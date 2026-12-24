// oxlint-disable effecttsgo/node-builtin-import -- Effect has no incremental digest.
import { MemoryInstallError, type MemoryManagedInstallStatus } from "@t3tools/contracts/memory";
import { cliArchiveTarCommand, parseChecksums } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as NodeCrypto from "node:crypto";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettingsService from "../serverSettings.ts";

const REPOSITORY_URL = "https://github.com/iglo-tech/iglo.memory";
const LATEST_URL = `${REPOSITORY_URL}/releases/latest`;
const EXECUTABLE = "iglo.memory";
const UPDATE_CHECK_INTERVAL = "24 hours";
const LOOKUP_TIMEOUT = "20 seconds";
const DOWNLOAD_TIMEOUT = "15 minutes";
const VERSION_CHECK_TIMEOUT = "30 seconds";
// The 0.2.0 tarballs are 29-40 MB.
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const STAGING_STALE_AFTER_MS = 24 * 60 * 60_000;
const PROGRESS_INTERVAL_MS = 500;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

const Version = Schema.String.check(Schema.isPattern(VERSION_PATTERN));
const ActiveRelease = Schema.Struct({ version: Version });
const InstalledRelease = Schema.Struct({
  version: Version,
  target: Schema.String,
  sha256: Schema.String,
});
const decodeVersion = Schema.decodeUnknownEffect(Version);
const decodeVersionOutput = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
);
const encodeActive = Schema.encodeEffect(Schema.fromJsonString(ActiveRelease));
const encodeInstalled = Schema.encodeEffect(Schema.fromJsonString(InstalledRelease));

/** What decides which release build, if any, runs on this host. */
export interface MemoryHostFacts {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  /** An x64 process translated by Rosetta on Apple silicon. */
  readonly rosetta: boolean;
  readonly libc: "gnu" | "musl" | undefined;
  /** `/proc/cpuinfo` flags; null when they could not be read. */
  readonly cpuFlags: ReadonlySet<string> | null;
}

/** Mirrors iglo.memory's install.sh: builds exist only for darwin-arm64 and linux-x64 (glibc, AVX2). */
export const memoryReleaseTarget = (
  host: MemoryHostFacts,
): MemoryManagedInstallStatus["platform"] => {
  const supported = (target: string) => ({ target, unsupportedReason: null });
  const unsupported = (unsupportedReason: string) => ({ target: null, unsupportedReason });
  if (host.platform === "darwin") {
    if (host.arch === "arm64" || (host.arch === "x64" && host.rosetta)) {
      return supported("darwin-arm64");
    }
    if (host.arch === "x64") return unsupported("iglo.memory has no build for Intel Macs.");
  }
  if (host.platform === "linux" && host.arch === "x64") {
    if (host.libc === "musl") {
      return unsupported(
        "iglo.memory needs glibc; musl-based Linux such as Alpine is not supported.",
      );
    }
    // Unreadable flags do not block: the staged `--version` run still catches a CPU without AVX2.
    if (host.cpuFlags !== null && !host.cpuFlags.has("avx2")) {
      return unsupported("iglo.memory needs a CPU with AVX2.");
    }
    return supported("linux-x64");
  }
  return unsupported(
    `iglo.memory has no build for ${host.platform}-${host.arch}. Releases cover macOS on Apple silicon and Linux x64 (glibc).`,
  );
};

const cpuFlagsOf = (cpuinfo: string) =>
  new Set(
    cpuinfo
      .split("\n")
      .filter((line) => line.startsWith("flags"))
      .flatMap((line) => (line.split(":")[1] ?? "").trim().split(/\s+/u)),
  );

const failure = (operation: MemoryInstallError["operation"], detail: string) =>
  new MemoryInstallError({ operation, detail });
const isInstallError = Schema.is(MemoryInstallError);

interface ActiveCopy {
  readonly version: string;
  readonly directory: string;
  readonly executable: string;
  readonly sha256: string;
}

interface MemoryInstallationService {
  readonly status: Effect.Effect<MemoryManagedInstallStatus>;
  readonly changes: Stream.Stream<MemoryManagedInstallStatus>;
  /** The active managed executable, kept on disk until the scope closes; null when none is installed. */
  readonly acquire: Effect.Effect<string | null, never, Scope.Scope>;
  /** Starts installing the latest release in the background; a running install is reused. */
  readonly install: Effect.Effect<MemoryManagedInstallStatus, MemoryInstallError>;
  /** As `install`, but only over an existing managed copy. */
  readonly update: Effect.Effect<MemoryManagedInstallStatus, MemoryInstallError>;
  readonly cancel: Effect.Effect<MemoryManagedInstallStatus>;
  readonly remove: Effect.Effect<MemoryManagedInstallStatus, MemoryInstallError>;
}

export class MemoryInstallation extends Context.Service<
  MemoryInstallation,
  MemoryInstallationService
>()("t3/memory/MemoryInstallation") {}

export interface MemoryInstallationOptions {
  readonly baseDir: string;
  /** Tests name the host instead of probing it. */
  readonly host?: MemoryHostFacts;
}

const isTerminal = (status: MemoryManagedInstallStatus) => status.state !== "installing";

export const makeMemoryInstallation = Effect.fn("makeMemoryInstallation")(function* (
  options: MemoryInstallationOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const runner = yield* ProcessRunner.ProcessRunner;
  const settingsService = yield* ServerSettingsService.ServerSettingsService;
  const environment = yield* HostProcess.Environment;
  const serviceScope = yield* Effect.scope;

  const detectHost = Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const arch = yield* HostProcess.Architecture;
    const rosetta =
      platform === "darwin" && arch === "x64"
        ? yield* runner
            .run({
              command: "sysctl",
              args: ["-n", "sysctl.proc_translated"],
              timeout: "5 seconds",
            })
            .pipe(
              Effect.map((output) => output.stdout.trim() === "1"),
              Effect.orElseSucceed(() => false),
            )
        : false;
    const cpuFlags =
      platform === "linux" && arch === "x64"
        ? yield* fs.readFileString("/proc/cpuinfo").pipe(
            Effect.map(cpuFlagsOf),
            Effect.orElseSucceed(() => null),
          )
        : null;
    return {
      platform,
      arch,
      rosetta,
      libc: platform === "linux" ? yield* HostProcess.LinuxLibc : undefined,
      cpuFlags,
    } satisfies MemoryHostFacts;
  });
  const host = options.host ?? (yield* detectHost);
  const platform = memoryReleaseTarget(host);
  const target = platform.target;

  const managedDirectory = path.join(options.baseDir, "tools", "iglo.memory");
  const activePath = path.join(managedDirectory, "active.json");
  const jobGate = yield* Semaphore.make(1);
  const leases = new Map<string, number>();
  let active: ActiveCopy | null = null;
  let running: Fiber.Fiber<void> | undefined;

  const state = yield* SubscriptionRef.make<MemoryManagedInstallStatus>({
    state: target === null ? "unsupported" : "notInstalled",
    phase: null,
    version: null,
    latestVersion: null,
    updateAvailable: false,
    downloadedBytes: 0,
    totalBytes: null,
    platform,
    lastError: null,
  });
  const settled = (current: MemoryManagedInstallStatus): MemoryManagedInstallStatus => ({
    ...current,
    state: target === null ? "unsupported" : active === null ? "notInstalled" : "installed",
    phase: null,
    version: active?.version ?? null,
    updateAvailable:
      active !== null &&
      current.latestVersion !== null &&
      compareSemverVersions(current.latestVersion, active.version) > 0,
    downloadedBytes: 0,
    totalBytes: null,
  });
  const settle = (patch: Partial<MemoryManagedInstallStatus> = {}) =>
    SubscriptionRef.update(state, (current) => settled({ ...current, ...patch }));

  const readRecord = Effect.fn("MemoryInstallation.readRecord")(function* <A>(
    file: string,
    schema: Schema.Codec<A>,
  ) {
    const info = yield* fs.stat(file);
    if (info.type !== "File" || Number(info.size) > 8192) {
      return yield* failure("install", "The managed iglo.memory record is invalid.");
    }
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(
      yield* fs.readFileString(file),
    );
  });

  const requireExecutable = Effect.fn("MemoryInstallation.requireExecutable")(function* (
    file: string,
  ) {
    const info = yield* fs.stat(file);
    if (info.type !== "File" || Number(info.size) === 0 || (info.mode & 0o111) === 0) {
      return yield* failure("install", "The iglo.memory release has no runnable executable.");
    }
  });

  const completedRelease = Effect.fn("MemoryInstallation.completedRelease")(function* (
    version: string,
  ) {
    yield* decodeVersion(version);
    const directory = path.join(managedDirectory, version);
    const record = yield* readRecord(
      path.join(directory, ".install-complete.json"),
      InstalledRelease,
    );
    if (record.version !== version || record.target !== target) {
      return yield* failure("install", "The managed iglo.memory record names another release.");
    }
    const executable = path.join(directory, EXECUTABLE);
    yield* requireExecutable(executable);
    return { version, directory, executable, sha256: record.sha256 } satisfies ActiveCopy;
  });

  /** A completed copy of exactly this release build, or none. */
  const matchingRelease = (version: string, sha256: string) =>
    completedRelease(version).pipe(
      Effect.option,
      Effect.map(Option.filter((copy) => copy.sha256 === sha256)),
    );

  /** The tag `releases/latest` redirects to, read from the redirect itself. */
  const lookupLatest = Effect.gen(function* () {
    const response = yield* http
      .execute(HttpClientRequest.head(LATEST_URL))
      .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));
    const location = response.headers["location"];
    const tag =
      response.status >= 300 &&
      response.status < 400 &&
      location !== undefined &&
      URL.canParse(location, LATEST_URL)
        ? /^\/iglo-tech\/iglo\.memory\/releases\/tag\/(v[^/]+)$/u.exec(
            new URL(location, LATEST_URL).pathname,
          )?.[1]
        : undefined;
    const version = tag?.slice(1);
    if (tag === undefined || version === undefined || !VERSION_PATTERN.test(version)) {
      return yield* failure("install", "GitHub did not name a published iglo.memory release.");
    }
    return { tag, version };
  }).pipe(
    Effect.timeout(LOOKUP_TIMEOUT),
    Effect.mapError((cause) =>
      isInstallError(cause)
        ? cause
        : failure(
            "install",
            "Could not reach GitHub to look up the latest iglo.memory release. Check the internet connection.",
          ),
    ),
    Effect.withSpan("MemoryInstallation.lookupLatest"),
  );

  const recordLatest = (latestVersion: string) =>
    SubscriptionRef.update(state, (current) => {
      const next = { ...current, latestVersion };
      return isTerminal(current) ? settled(next) : next;
    });

  const runTar = Effect.fn("MemoryInstallation.runTar")(function* (args: ReadonlyArray<string>) {
    const output = yield* runner
      .run({
        command: cliArchiveTarCommand(host.platform, environment),
        args,
        timeout: "2 minutes",
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (output === null || output.code !== 0) {
      return yield* failure("install", "Could not unpack the downloaded iglo.memory release.");
    }
    return output.stdout.trim().split(/\r?\n/u);
  });

  /** Only regular files and directories with plain relative names, as in the managed Codex install. */
  const extractSafely = Effect.fn("MemoryInstallation.extractSafely")(function* (
    archive: string,
    into: string,
  ) {
    const entries = yield* runTar(["-tzf", archive]);
    const types = yield* runTar(["-tvzf", archive]);
    const unsafe =
      entries.length > 1000 ||
      entries.length !== types.length ||
      types.some((line) => !["-", "d"].includes(line[0] ?? "")) ||
      entries.some((entry) => {
        const parts = entry.replace(/\/$/u, "").split("/");
        return (
          !entry ||
          entry.includes("\\") ||
          entry.startsWith("/") ||
          parts.some((part) => part === ".." || part === "." || part === "" || part.includes(":"))
        );
      });
    if (unsafe) {
      return yield* failure("install", "The iglo.memory archive contains unsafe entries.");
    }
    if (!entries.some((entry) => entry.replace(/^\.\//u, "") === EXECUTABLE)) {
      return yield* failure("install", "The iglo.memory archive has no iglo.memory executable.");
    }
    yield* runTar(["-xzf", archive, "-C", into]);
  });

  /** The staged binary must run here and report the release's version before anything switches to it. */
  const checkVersion = Effect.fn("MemoryInstallation.checkVersion")(function* (
    executable: string,
    version: string,
  ) {
    const output = yield* runner
      .run({ command: executable, args: ["--version"], timeout: VERSION_CHECK_TIMEOUT })
      .pipe(Effect.orElseSucceed(() => null));
    const reported =
      output !== null && output.code === 0
        ? yield* decodeVersionOutput(output.stdout.trim()).pipe(
            Effect.map((decoded) => decoded.version),
            Effect.orElseSucceed(() => null),
          )
        : null;
    if (reported !== version) {
      return yield* failure(
        "install",
        reported === null
          ? `The downloaded iglo.memory ${version} does not run on this host. The previous copy is unchanged.`
          : `The downloaded iglo.memory reports version ${reported}, not ${version}. The previous copy is unchanged.`,
      );
    }
  });

  // Best effort; a leased directory is still running a command and goes on the next activation.
  // Another server sharing this base dir may have activated a different version, so the
  // on-disk pointer decides what stays. Leases are per process: a peer's older copy is not held.
  const pruneInactive = Effect.gen(function* () {
    const pointer = yield* readRecord(activePath, ActiveRelease);
    for (const entry of yield* fs.readDirectory(managedDirectory)) {
      if (entry === pointer.version || entry === active?.version || !VERSION_PATTERN.test(entry)) {
        continue;
      }
      const directory = path.join(managedDirectory, entry);
      if (leases.has(directory)) continue;
      yield* fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore);
    }
  }).pipe(
    jobGate.withPermitsIfAvailable(1),
    Effect.ignore,
    Effect.withSpan("MemoryInstallation.pruneInactive"),
  );

  const activate = Effect.fn("MemoryInstallation.activate")(
    function* (version: string) {
      const copy = yield* completedRelease(version);
      const temporary = yield* fs.makeTempDirectoryScoped({
        directory: managedDirectory,
        prefix: ".active-",
      });
      const pointer = path.join(temporary, "active.json");
      yield* fs.writeFileString(pointer, yield* encodeActive({ version }), {
        mode: 0o600,
        flag: "wx",
      });
      yield* fs.rename(pointer, activePath);
      active = copy;
      yield* pruneInactive;
    },
    Effect.scoped,
    Effect.uninterruptible,
  );

  // The timeout covers the request too: a connection that stalls before the body must end the install.
  const download = Effect.fn("MemoryInstallation.download")(function* (
    url: string,
    sha256: string,
    archive: string,
  ) {
    const response = yield* http
      .execute(HttpClientRequest.get(url))
      .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    const length = Number(response.headers["content-length"]);
    yield* SubscriptionRef.update(state, (current): MemoryManagedInstallStatus => ({
      ...current,
      phase: "downloading",
      downloadedBytes: 0,
      totalBytes: Number.isFinite(length) && length > 0 ? length : null,
    }));
    const hash = NodeCrypto.createHash("sha256");
    let downloadedBytes = 0;
    let reportedAt = yield* Clock.currentTimeMillis;
    yield* response.stream.pipe(
      Stream.tap((chunk) =>
        Effect.gen(function* () {
          downloadedBytes += chunk.byteLength;
          if (downloadedBytes > MAX_ARCHIVE_BYTES) {
            return yield* failure("install", "The iglo.memory download is larger than expected.");
          }
          hash.update(chunk);
          const now = yield* Clock.currentTimeMillis;
          if (now - reportedAt >= PROGRESS_INTERVAL_MS) {
            reportedAt = now;
            yield* SubscriptionRef.update(state, (current) => ({ ...current, downloadedBytes }));
          }
        }),
      ),
      Stream.run(fs.sink(archive, { flag: "wx", mode: 0o600 })),
    );
    yield* SubscriptionRef.update(state, (current) => ({ ...current, downloadedBytes }));
    if (hash.digest("hex") !== sha256) {
      return yield* failure(
        "install",
        "The iglo.memory download failed its SHA-256 check. Nothing was installed.",
      );
    }
  }, Effect.timeout(DOWNLOAD_TIMEOUT));

  const installRelease = Effect.fn("MemoryInstallation.installRelease")(function* (
    release: { readonly tag: string; readonly version: string },
    assetTarget: string,
  ) {
    const base = `${REPOSITORY_URL}/releases/download/${release.tag}`;
    const fileName = `iglo.memory-${assetTarget}.tar.gz`;
    const checksums = yield* http.execute(HttpClientRequest.get(`${base}/SHA256SUMS`)).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.timeout(LOOKUP_TIMEOUT),
      Effect.catchTags({
        TimeoutError: () =>
          failure("install", "GitHub did not send the iglo.memory checksums in time. Try again."),
      }),
    );
    const sha256 = parseChecksums(checksums).get(fileName);
    if (sha256 === undefined) {
      return yield* failure(
        "install",
        `The iglo.memory ${release.version} release lists no checksum for ${fileName}.`,
      );
    }
    yield* fs.makeDirectory(managedDirectory, { recursive: true });
    // Servers sharing this base dir never replace a completed release directory: they adopt a
    // matching one, including the one a peer renamed in first, so no process deletes a copy
    // another may have active.
    const destination = path.join(managedDirectory, release.version);
    const existing = yield* matchingRelease(release.version, sha256);
    if (Option.isSome(existing)) {
      yield* checkVersion(existing.value.executable, release.version);
      yield* activate(release.version);
      return;
    }
    if (yield* fs.exists(destination)) {
      return yield* failure(
        "install",
        `The managed iglo.memory ${release.version} folder differs from the official release. Remove the managed copy and install again.`,
      );
    }
    const staging = yield* fs.makeTempDirectoryScoped({
      directory: managedDirectory,
      prefix: ".install-",
    });
    const archive = path.join(staging, fileName);
    const runtime = path.join(staging, "runtime");
    yield* fs.makeDirectory(runtime);
    yield* download(`${base}/${fileName}`, sha256, archive);
    yield* SubscriptionRef.update(state, (current): MemoryManagedInstallStatus => ({
      ...current,
      phase: "verifying",
    }));
    yield* extractSafely(archive, runtime);
    yield* requireExecutable(path.join(runtime, EXECUTABLE));
    yield* checkVersion(path.join(runtime, EXECUTABLE), release.version);
    yield* fs.writeFileString(
      path.join(runtime, ".install-complete.json"),
      yield* encodeInstalled({ version: release.version, target: assetTarget, sha256 }),
      { flag: "wx", mode: 0o600 },
    );
    yield* fs
      .rename(runtime, destination)
      .pipe(
        Effect.catch((cause) =>
          matchingRelease(release.version, sha256).pipe(
            Effect.flatMap((peer) => (Option.isSome(peer) ? Effect.void : Effect.fail(cause))),
          ),
        ),
      );
    yield* activate(release.version);
  }, Effect.scoped);

  const installLatest = Effect.fn("MemoryInstallation.installLatest")(
    function* (assetTarget: string) {
      const latest = yield* lookupLatest;
      yield* recordLatest(latest.version);
      if (active?.version === latest.version) {
        yield* pruneInactive;
        return;
      }
      yield* installRelease(latest, assetTarget);
    },
    Effect.catchTags({
      HttpClientError: (cause) =>
        failure(
          "install",
          cause.reason._tag === "StatusCodeError"
            ? `GitHub returned HTTP ${cause.reason.response.status} for the iglo.memory release. Try again later.`
            : "The iglo.memory download was interrupted. Check the internet connection and try again.",
        ),
      TimeoutError: () => failure("install", "The iglo.memory download timed out. Try again."),
    }),
    Effect.mapError((cause) =>
      isInstallError(cause)
        ? cause
        : failure(
            "install",
            "Could not install iglo.memory. Check disk space and access to the iglo.code home.",
          ),
    ),
  );

  /** The running install, or a new one; the fiber never fails. */
  const begin = (operation: "install" | "update") =>
    jobGate.withPermit(
      Effect.gen(function* () {
        if (running !== undefined) return running;
        if (target === null) {
          return yield* failure(operation, platform.unsupportedReason ?? "Unsupported platform.");
        }
        if (operation === "update" && active === null) {
          return yield* failure("update", "iglo.memory is not installed by iglo.code.");
        }
        yield* SubscriptionRef.update(state, (current): MemoryManagedInstallStatus => ({
          ...current,
          state: "installing",
          phase: "resolving",
          downloadedBytes: 0,
          totalBytes: null,
        }));
        // Held until `running` names this fiber, so even an instant finish clears it.
        const registered = yield* Deferred.make<void>();
        const work = Deferred.await(registered).pipe(
          Effect.andThen(Effect.interruptible(installLatest(target))),
          // The settled state is the last thing observers see, after pruning and with `running` cleared.
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              running = undefined;
              if (Exit.isSuccess(exit)) return settle({ lastError: null });
              if (Cause.hasInterruptsOnly(exit.cause)) return settle();
              return settle({
                lastError: Option.match(Cause.findErrorOption(exit.cause), {
                  onNone: () => "Could not finish installing iglo.memory.",
                  onSome: (error) => error.detail,
                }),
              });
            }),
          ),
          Effect.ignoreCause,
        );
        const fiber = yield* Effect.forkIn(work, serviceScope);
        running = fiber;
        yield* Deferred.succeed(registered, undefined);
        return fiber;
      }).pipe(Effect.uninterruptible),
    );

  const setManagedInstall = (managedInstall: boolean) =>
    settingsService.getSettings.pipe(
      Effect.flatMap((current) =>
        current.memory.managedInstall === managedInstall
          ? Effect.void
          : settingsService.updateSettings({ memory: { managedInstall } }),
      ),
      Effect.ignore({ log: true }),
    );

  // Set while `install` turns managed install on, so the settings watcher does not check again.
  let turnedOnByInstall = false;
  const install = Effect.gen(function* () {
    yield* begin("install");
    // On here means "keep it installed and current", so a restart does not leave it behind.
    const settings = yield* settingsService.getSettings.pipe(Effect.option);
    if (Option.isSome(settings) && !settings.value.memory.managedInstall) {
      turnedOnByInstall = true;
      yield* settingsService.updateSettings({ memory: { managedInstall: true } }).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            turnedOnByInstall = false;
          }),
        ),
        Effect.ignore({ log: true }),
      );
    }
    return yield* SubscriptionRef.get(state);
  }).pipe(Effect.withSpan("MemoryInstallation.install"));

  const update = begin("update").pipe(
    Effect.andThen(SubscriptionRef.get(state)),
    Effect.withSpan("MemoryInstallation.update"),
  );

  const cancel = Effect.gen(function* () {
    if (running !== undefined) yield* Fiber.interrupt(running);
    return yield* SubscriptionRef.get(state);
  }).pipe(Effect.withSpan("MemoryInstallation.cancel"));

  const remove = jobGate
    .withPermit(
      Effect.gen(function* () {
        if (running !== undefined) {
          return yield* failure("remove", "Cancel the running iglo.memory install first.");
        }
        if (leases.size > 0) {
          return yield* failure(
            "remove",
            "iglo.memory is running a command. Try again in a moment.",
          );
        }
        // Cleared first: a failed delete must not leave `acquire` handing out a half-deleted copy.
        active = null;
        yield* fs.remove(managedDirectory, { recursive: true, force: true }).pipe(
          Effect.mapError(() =>
            failure("remove", "Could not delete the managed iglo.memory copy."),
          ),
          Effect.tapError(() => settle()),
        );
        yield* settle({ lastError: null });
        // Off, or the next start would install it again.
        yield* setManagedInstall(false);
        return yield* SubscriptionRef.get(state);
      }).pipe(Effect.uninterruptible),
    )
    .pipe(Effect.withSpan("MemoryInstallation.remove"));

  // The gate orders leases against `remove` and pruning; `begin` holds it only to fork, so an
  // install in progress does not block commands.
  const acquire = Effect.acquireRelease(
    jobGate.withPermit(
      Effect.sync(() => {
        const copy = active;
        if (copy !== null) leases.set(copy.directory, (leases.get(copy.directory) ?? 0) + 1);
        return copy;
      }),
    ),
    (copy) =>
      Effect.sync(() => {
        if (copy === null) return;
        const remaining = (leases.get(copy.directory) ?? 1) - 1;
        if (remaining > 0) leases.set(copy.directory, remaining);
        else leases.delete(copy.directory);
      }),
  ).pipe(Effect.map((copy) => copy?.executable ?? null));

  /** While managed install is on: installs when missing, otherwise looks for an update and applies it. */
  const scheduledCheck = Effect.gen(function* () {
    if (target === null) return;
    const settings = yield* settingsService.getSettings;
    if (!settings.memory.managedInstall) return;
    if (active === null) {
      yield* Fiber.await(yield* begin("install"));
      return;
    }
    if (!settings.enableProviderUpdateChecks) return;
    const latest = yield* lookupLatest;
    yield* recordLatest(latest.version);
    if ((yield* SubscriptionRef.get(state)).updateAvailable) {
      yield* Fiber.await(yield* begin("update"));
    }
  }).pipe(Effect.ignore({ log: true }), Effect.withSpan("MemoryInstallation.scheduledCheck"));

  /** The settings watcher's reaction to managed install turning on. */
  const managedInstallTurnedOn = Effect.suspend(() => {
    if (!turnedOnByInstall) return scheduledCheck;
    turnedOnByInstall = false;
    return Effect.void;
  });

  // Startup: drop abandoned staging, then adopt the active copy if it is complete.
  yield* Effect.gen(function* () {
    if (!(yield* fs.exists(managedDirectory))) return;
    const now = yield* Clock.currentTimeMillis;
    for (const entry of yield* fs.readDirectory(managedDirectory)) {
      if (!entry.startsWith(".install-") && !entry.startsWith(".active-")) continue;
      const info = yield* fs.stat(path.join(managedDirectory, entry)).pipe(Effect.option);
      const modifiedAt = Option.isSome(info)
        ? Option.match(info.value.mtime, { onNone: () => now, onSome: (date) => date.getTime() })
        : now;
      if (now - modifiedAt < STAGING_STALE_AFTER_MS) continue;
      yield* fs
        .remove(path.join(managedDirectory, entry), { recursive: true, force: true })
        .pipe(Effect.ignore);
    }
    if (!(yield* fs.exists(activePath))) return;
    const pointer = yield* readRecord(activePath, ActiveRelease);
    active = yield* completedRelease(pointer.version);
    yield* settle();
    yield* pruneInactive;
  }).pipe(
    Effect.catch(() =>
      settle({ lastError: "The managed iglo.memory copy is incomplete. Install it again." }),
    ),
  );

  return {
    installation: MemoryInstallation.of({
      status: SubscriptionRef.get(state),
      changes: SubscriptionRef.changes(state),
      acquire,
      install,
      update,
      cancel,
      remove,
    }),
    scheduledCheck,
    managedInstallTurnedOn,
  };
});

export const layer = Layer.effect(
  MemoryInstallation,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const settingsService = yield* ServerSettingsService.ServerSettingsService;
    const { installation, scheduledCheck, managedInstallTurnedOn } = yield* makeMemoryInstallation({
      baseDir: config.baseDir,
    });
    // Dev servers skip it: each fresh worktree would download a release into its own home.
    // Installing from Settings still works there.
    if (config.devUrl === undefined) {
      // Never on the startup path: a slow GitHub must not hold the server.
      yield* scheduledCheck.pipe(
        Effect.repeat(Schedule.spaced(UPDATE_CHECK_INTERVAL)),
        Effect.forkScoped,
      );
    }
    // Turning managed install on installs right away rather than at the next daily check.
    let managedInstall = (yield* settingsService.getSettings.pipe(Effect.option)).pipe(
      Option.match({ onNone: () => true, onSome: (settings) => settings.memory.managedInstall }),
    );
    yield* settingsService.streamChanges.pipe(
      Stream.runForEach((settings) => {
        const turnedOn = !managedInstall && settings.memory.managedInstall;
        managedInstall = settings.memory.managedInstall;
        return turnedOn ? managedInstallTurnedOn : Effect.void;
      }),
      Effect.forkScoped,
    );
    return installation;
  }),
);
