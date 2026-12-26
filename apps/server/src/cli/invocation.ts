import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import { readPosixLauncherTarget } from "../cloud/pinnedRuntime.ts";

const PINNED_RUNTIME_ENTRY = /^(.*)\/runtime\/versions\/[^/]+\/iglo\.code$/;
const MAX_SYMLINK_HOPS = 40;

/** Follows a chain of links to the one that points into a runtime/versions dir, like the kernel would. */
export const followLauncherSymlinks = Effect.fn("invocation.followLauncherSymlinks")(function* (
  launchedAs: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = launchedAs;
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop++) {
    const link = yield* fs.readLink(current).pipe(Effect.option);
    if (Option.isNone(link)) return undefined;
    // A relative target resolves from the link's real directory, not the spelling that reached it.
    const realDir = yield* fs.realPath(path.dirname(current)).pipe(Effect.option);
    if (Option.isNone(realDir)) return undefined;
    const target = path.resolve(realDir.value, link.value);
    if (PINNED_RUNTIME_ENTRY.test(target)) {
      return { launcher: path.join(realDir.value, path.basename(current)), target };
    }
    current = target;
  }
  return undefined;
});

/** Standalone executables report their own path; source runs report the entry script. */
export const resolveEntryPath = Effect.gen(function* () {
  if (yield* HostProcess.IsExecutable) return yield* HostProcess.ExecutablePath;
  return (yield* HostProcess.Arguments)[1] ?? "";
});

/** Installs come from the release installer, which puts `iglo.code` on PATH. */
export const resolveCliCommand = (subcommand: string) => Effect.succeed(`iglo.code ${subcommand}`);

const shellWord = (value: string) =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`;

/** PowerShell also treats typographic quotes as delimiters; escape them and suppress expansion. */
const powershellWord = (value: string) =>
  `"${value
    .replaceAll("`", "``")
    .replaceAll("$", "`$")
    .replace(/["\u201C\u201D\u201E]/g, "$&$&")}"`;

export const hostShellWord = (platform: NodeJS.Platform, value: string) =>
  platform === "win32" ? powershellWord(value) : shellWord(value);

/** Script installs have no single launcher; desktop shims and standalone binaries do. */
const resolveInstallLauncher = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const shim = (yield* HostProcess.Environment).IGLO_CODE_CLI_PATH?.trim();
  if (shim && (yield* fs.exists(shim).pipe(Effect.orElseSucceed(() => false)))) {
    return Option.some(shim);
  }
  return (yield* HostProcess.IsExecutable)
    ? Option.some(yield* HostProcess.ExecutablePath)
    : Option.none<string>();
});

/**
 * Uses this install's `iglo.code` on PATH, or its absolute launcher path.
 * Arguments are quoted for POSIX shells or PowerShell on Windows.
 */
export const resolveHostCliCommand = Effect.fn("invocation.resolveHostCliCommand")(function* (
  subcommand: string,
  args: ReadonlyArray<string> = [],
  systemPathOnly = false,
) {
  const platform = yield* HostProcess.Platform;
  const withArgs = (prefix: string) =>
    // An empty subcommand names the root `iglo.code` command.
    [prefix.trimEnd(), ...args.map((arg) => hostShellWord(platform, arg))].join(" ");
  const command = yield* resolveCliCommand(subcommand);
  const onPath = yield* resolveCommandPath("iglo.code");
  if (onPath !== null) {
    const path = yield* Path.Path;
    const shim = (yield* HostProcess.Environment).IGLO_CODE_CLI_PATH?.trim();
    const fs = yield* FileSystem.FileSystem;
    const real = (file: string) => fs.realPath(file).pipe(Effect.orElseSucceed(() => null));
    // Windows `t3.cmd` shims are text files that never realpath to the executable they run.
    const own = shim
      ? yield* real(shim)
      : platform !== "win32" && (yield* HostProcess.IsExecutable)
        ? yield* resolveEntryPath.pipe(
            Effect.flatMap((entry) =>
              real(entry).pipe(Effect.map((resolved) => resolved ?? entry)),
            ),
          )
        : null;
    const realOnPath = own === null ? null : yield* real(onPath);
    const launcherTarget =
      own === null || realOnPath === null || realOnPath === own || platform === "win32"
        ? undefined
        : yield* readPosixLauncherTarget(realOnPath);
    const matchesLauncher =
      launcherTarget !== undefined &&
      path.isAbsolute(launcherTarget) &&
      (yield* real(launcherTarget)) === own;
    if (own === null || realOnPath === own || matchesLauncher) {
      const searchPath = (yield* HostProcess.Environment).PATH ?? "";
      // With an empty or relative PATH entry, plain `iglo.code` depends on the directory it runs from.
      const cwdDependent =
        platform !== "win32" &&
        searchPath.length > 0 &&
        searchPath.split(":").some((entry) => !path.isAbsolute(entry));
      const outsideSystemPath =
        systemPathOnly && !ROOT_PATH_DIRECTORIES.includes(path.dirname(onPath));
      if (!cwdDependent && !outsideSystemPath)
        return { command: withArgs(command), launcher: false };
      const quoted = hostShellWord(platform, path.resolve(onPath));
      return { command: withArgs(`${quoted} ${subcommand}`), launcher: false };
    }
  }
  const launcher = yield* resolveInstallLauncher;
  if (Option.isNone(launcher)) return { command: withArgs(command), launcher: false };
  // PowerShell runs a quoted path only through the call operator.
  const quoted = hostShellWord(platform, launcher.value);
  const call = platform === "win32" ? `& ${quoted}` : quoted;
  return { command: withArgs(`${call} ${subcommand}`), launcher: true };
});

/** A hint's command, run against the caller's `--base-dir` when one was given. */
export const resolveHostCliHint = (
  subcommand: string,
  baseDir: Option.Option<string>,
  args: ReadonlyArray<string> = [],
) =>
  resolveHostCliCommand(subcommand, [
    ...Option.match(baseDir, { onNone: () => [], onSome: (dir) => ["--base-dir", dir] }),
    ...args,
  ]).pipe(Effect.map(({ command }) => command));

/**
 * `iglo.code <subcommand>` as root, for setup a person runs once on the host. `sudo`
 * resets PATH on most distributions, which drops a user-installed Bun and the CLI.
 * The command carries PATH through unless the runtime is on root's PATH too.
 * An absolute launcher needs neither.
 */
export const resolveRootCliCommand = Effect.fn("invocation.resolveRootCliCommand")(function* (
  subcommand: string,
  args: ReadonlyArray<string> = [],
) {
  const executablePath = yield* HostProcess.ExecutablePath;
  const systemRuntime = ROOT_PATH_DIRECTORIES.some((directory) =>
    executablePath.startsWith(`${directory}/`),
  );
  const { command, launcher } = yield* resolveHostCliCommand(subcommand, args, systemRuntime);
  return launcher || systemRuntime ? `sudo ${command}` : `sudo env "PATH=$PATH" ${command}`;
});

const ROOT_PATH_DIRECTORIES = [
  "/usr/local/sbin",
  "/usr/local/bin",
  "/usr/sbin",
  "/usr/bin",
  "/sbin",
  "/bin",
];
