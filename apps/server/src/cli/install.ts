import * as HostProcess from "@t3tools/shared/HostProcess";
import { pathSetupCommand, resolveCommandPath } from "@t3tools/shared/shell";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";

import packageJson from "../../package.json" with { type: "json" };
import {
  generatedWindowsShimTarget,
  isVersionExecutable,
  readPosixLauncherTarget,
  recordPinnedRuntimeLauncher,
  writePosixLauncher,
} from "../cloud/pinnedRuntime.ts";
import { hostShellWord } from "./invocation.ts";

export class CliInstallError extends Schema.TaggedError<CliInstallError>()("CliInstallError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }
}

/** `<T3 home>/runtime/versions/<version>/iglo.code`: the layout the install script and updates share. */
const standaloneRuntime = Effect.gen(function* () {
  const path = yield* Path.Path;
  if (!(yield* HostProcess.IsExecutable)) return Option.none();
  const executable = yield* HostProcess.ExecutablePath;
  const versionsDir = path.dirname(path.dirname(executable));
  const runtimeDir = path.dirname(versionsDir);
  if (path.basename(versionsDir) !== "versions" || path.basename(runtimeDir) !== "runtime") {
    return Option.none();
  }
  return Option.some({ executable, versionsDir, runtimeDir });
});

/** Installs this runtime as the `iglo.code` command the way the install scripts do, replacing only our own launcher. */
export const installCli = Effect.fn("cli.install.install")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const runtime = yield* standaloneRuntime;
  const windows = platform === "win32";
  if (Option.isNone(runtime)) {
    return yield* new CliInstallError({
      reason:
        "Only the standalone iglo.code can install itself. Use `curl -fsSL https://raw.githubusercontent.com/iglo-tech/iglo.code/main/scripts/install.sh | sh`.",
    });
  }
  const { executable, versionsDir, runtimeDir } = runtime.value;
  // cmd.exe expands `%` and reads the shim in the OEM code page, so such a path would not run.
  if (windows && /[%\u0080-\uffff]/.test(executable)) {
    return yield* new CliInstallError({
      reason: `An iglo.code.cmd cannot run ${executable}, because the path has % or non-ASCII characters. Run it from that path directly.`,
    });
  }
  // Absolute, so the PATH hint never adds a folder that changes with the working directory.
  const binDir = path.resolve(
    environment.IGLO_CODE_INSTALL_BIN_DIR?.trim() || path.join(home, ".local", "bin"),
  );
  const name = windows ? "iglo.code.cmd" : "iglo.code";
  const link = path.join(binDir, name);
  const failed = (reason: string) => (cause: unknown) => new CliInstallError({ reason, cause });

  // Walk the target a segment at a time from a real directory, as the kernel does, so `..` after
  // a symlinked directory leaves that symlink's target. Past the first missing segment nothing can
  // be resolved (a pruned version), so a `..` there is refused rather than guessed.
  const baseDir = path.dirname(runtimeDir);
  const realVersionsDir = yield* fs
    .realPath(versionsDir)
    .pipe(Effect.orElseSucceed(() => versionsDir));
  const realBaseDir = yield* fs.realPath(baseDir).pipe(Effect.orElseSucceed(() => baseDir));
  const resolveTarget = Effect.fn("cli.install.resolve_target")(function* (
    target: string | undefined,
    from = ".",
  ) {
    if (target === undefined) return undefined;
    const root = path.parse(target).root;
    const start = yield* fs.realPath(root === "" ? from : root).pipe(Effect.option);
    if (Option.isNone(start)) return undefined;
    let resolved = start.value;
    let missing = false;
    // A backslash is an ordinary filename character on POSIX.
    for (const segment of target.slice(root.length).split(windows ? /[\\/]/ : "/")) {
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        if (missing) return undefined;
        resolved = path.dirname(resolved);
        continue;
      }
      const next = path.join(resolved, segment);
      if (!missing) {
        const real = yield* fs.realPath(next).pipe(Effect.option);
        if (Option.isSome(real)) {
          resolved = real.value;
          continue;
        }
        // A dangling link points somewhere else, not at this path.
        if (Option.isSome(yield* fs.readLink(next).pipe(Effect.option))) return undefined;
        missing = true;
      }
      resolved = next;
    }
    return resolved;
  });
  const current = windows
    ? yield* fs
        .readFileString(link)
        .pipe(Effect.map(generatedWindowsShimTarget), Effect.flatMap(resolveTarget), Effect.option)
    : yield* fs.readLink(link).pipe(
        Effect.flatMap((target) => resolveTarget(target, binDir)),
        // Not a link: the script this command and the install scripts write.
        Effect.catch(() => readPosixLauncherTarget(link).pipe(Effect.flatMap(resolveTarget))),
        Effect.option,
        Effect.map(Option.filter((target) => target !== undefined)),
      );
  // A dangling symlink is occupied too: writing the shim would follow it.
  const occupied =
    Option.isSome(current) ||
    (yield* fs.exists(link)) ||
    Option.isSome(yield* fs.readLink(link).pipe(Effect.option));
  if (
    occupied &&
    !(
      Option.isSome(current) &&
      current.value !== undefined &&
      (isVersionExecutable(path, versionsDir, current.value) ||
        isVersionExecutable(path, realVersionsDir, current.value) ||
        // This home's desktop launcher, which install.sh also replaces.
        current.value === path.join(baseDir, "bin", name) ||
        current.value === path.join(realBaseDir, "bin", name))
    )
  ) {
    return yield* new CliInstallError({
      reason: `Another iglo.code is already at ${link}. Remove it, then run this again.`,
    });
  }

  yield* fs
    .makeDirectory(binDir, { recursive: true })
    .pipe(Effect.mapError(failed(`Could not create ${binDir}.`)));
  // An empty spot is created exclusively, so a file that appears after the check above is kept.
  if (windows) {
    yield* fs
      .writeFileString(link, `@echo off\r\n"${executable}" %*`, occupied ? {} : { flag: "wx" })
      .pipe(Effect.mapError(failed(`Could not write ${link}.`)));
  } else {
    yield* writePosixLauncher({ launcher: link, executable, exclusive: !occupied }).pipe(
      Effect.mapError(failed(`Could not write ${link}.`)),
    );
  }

  // Pruning keeps what recorded launchers point at; a background service cannot see binDir otherwise.
  const recorded = path.join(
    yield* fs.realPath(binDir).pipe(Effect.orElseSucceed(() => binDir)),
    name,
  );
  yield* recordPinnedRuntimeLauncher({
    baseDir: path.dirname(runtimeDir),
    launcher: recorded,
  }).pipe(
    Effect.catch(() =>
      Console.error(
        `Warning: could not record ${recorded} in ${path.join(runtimeDir, "launchers")}. Cleanup may remove the version it runs.`,
      ),
    ),
  );

  // resolve() drops trailing separators, so `~/.local/bin/` on PATH still matches.
  const normalize = (value: string) =>
    windows ? path.resolve(value).toLowerCase() : path.resolve(value);
  const same = (entry: string) => entry !== "" && normalize(entry) === normalize(binDir);
  const rawPath = environment.PATH ?? environment.Path ?? "";
  const entries = rawPath === "" ? [] : rawPath.split(windows ? ";" : ":");
  let cwd = yield* Effect.catchDefect(HostProcess.WorkingDirectory, () => Effect.undefined);
  // An iglo.code earlier on PATH runs instead, and an added folder goes last.
  const firstOther = Effect.gen(function* () {
    for (const entry of entries) {
      const absolute = path.isAbsolute(entry);
      if ((windows || absolute) && same(entry)) return null;
      const dir = absolute ? entry : windows || !cwd ? undefined : path.resolve(cwd, entry);
      if (dir === undefined) continue;
      for (const name of windows ? ["iglo.code.cmd", "iglo.code.exe"] : ["iglo.code"]) {
        const candidate = path.join(dir, name);
        if (!(yield* resolveCommandPath(candidate, { env: environment }))) continue;
        if (windows) return candidate;
        const resolved = yield* fs.realPath(candidate).pipe(Effect.orElseSucceed(() => candidate));
        if (normalize(resolved) !== normalize(recorded)) return candidate;
        if (absolute) return null;
        cwd = undefined; // Ours already won in cwd; later relative entries lose.
      }
    }
    return undefined;
  });
  // null: this launcher runs first; a path: another iglo.code does; undefined: no iglo.code on PATH.
  const found = yield* firstOther;
  return {
    link,
    onPath: found === null,
    shadowedBy: found ?? undefined,
    pathCommand:
      found !== undefined
        ? undefined
        : windows
          ? // PowerShell; it covers this window only, since changing the saved PATH would flatten
            // its %VAR% entries. A `;` would split the folder.
            binDir.includes(";")
            ? undefined
            : `$env:Path += ';${binDir.replaceAll("'", "''")}'`
          : pathSetupCommand({
              directory: binDir,
              home,
              shell: environment.SHELL,
              platform,
              configHome: environment.XDG_CONFIG_HOME,
              zdotdir: environment.ZDOTDIR,
            }),
    binDir,
  };
});

const reportInstalled = Effect.fn("cli.install.report")(function* (
  installed: Effect.Success<ReturnType<typeof installCli>>,
) {
  yield* Console.log(`Installed iglo.code ${packageJson.version} at ${installed.link}.`);
  if (installed.shadowedBy !== undefined) {
    const platform = yield* HostProcess.Platform;
    // Command Prompt and PowerShell share no quoted form, so Windows keeps the bare path.
    const launcher =
      platform === "win32" ? installed.link : hostShellWord(platform, installed.link);
    return yield* Console.log(
      `Another iglo.code at ${installed.shadowedBy} runs first, so run ${launcher} to use this one.`,
    );
  }
  if (installed.onPath) return yield* Console.log("Run `iglo.code` to get started.");
  if (installed.pathCommand === undefined) {
    return yield* Console.log(`Add ${installed.binDir} to your PATH, then run \`iglo.code\`.`);
  }
  if ((yield* HostProcess.Platform) === "win32") {
    yield* Console.log(
      `${installed.binDir} is not on your PATH yet. In this PowerShell window, run:`,
    );
    yield* Console.log(`  ${installed.pathCommand}`);
    return yield* Console.log(
      "Then run `iglo.code`. For new windows, add the folder to your PATH.",
    );
  }
  yield* Console.log(`${installed.binDir} is not on your PATH yet. Add it with:`);
  yield* Console.log(`  ${installed.pathCommand}`);
  yield* Console.log("Then open a new terminal and run `iglo.code`.");
});

export const installCommand = Command.make("install").pipe(
  Command.withDescription("Install this version as the `iglo.code` command."),
  Command.withHandler(() =>
    installCli().pipe(
      Effect.flatMap(reportInstalled),
      // Without a cause, the message is the whole story: print it, not a stack.
      Effect.catchIf(
        (error) => error.cause === undefined,
        (error) =>
          Effect.fail(new CliError.UserError({ cause: error, userMessage: error.message })),
      ),
    ),
  ),
);
