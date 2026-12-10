import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export const BUN_VERSION = "1.4.5";

// Experimental AOT (`bun build --compile --aot`) is canary-only on 1.4.5.
// Remove this pin and bump BUN_VERSION once AOT lands in stable Bun.
export const BUN_AOT_RELEASE: string | undefined = "canary";

export const isSupportedBunVersion = (version: string | undefined): boolean => {
  if (version === undefined || !/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(version)) return false;
  const [major = 0, minor = 0, patch = 0] = version.split(/[.+-]/u).map(Number);
  const [minimumMajor = 0, minimumMinor = 0, minimumPatch = 0] = BUN_VERSION.split(".").map(Number);
  return (
    major > minimumMajor ||
    (major === minimumMajor &&
      (minor > minimumMinor || (minor === minimumMinor && patch >= minimumPatch)))
  );
};

import * as HostProcess from "./HostProcess.ts";
import { resolveCommandPaths } from "./shell.ts";

const BunRuntimeFeature = Schema.Literals([
  "Local device support",
  "Device automation",
  "Antigravity",
  "Antigravity sign-in",
]);

export const bunRuntimeUnavailableMessage = (feature: typeof BunRuntimeFeature.Type): string =>
  `${feature} requires Bun ${BUN_VERSION} or newer. Install Bun and make sure bun is on PATH, then retry.`;

export class BunRuntimeUnavailableError extends Schema.TaggedError<BunRuntimeUnavailableError>()(
  "BunRuntimeUnavailableError",
  { feature: BunRuntimeFeature, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return bunRuntimeUnavailableMessage(this.feature);
  }
}

export interface SelfInvocation {
  /** The binary to spawn: Bun or the compiled T3 executable. */
  readonly command: string;
  /**
   * The absolute entrypoint script to place before the subcommand, or
   * undefined for the compiled binary, which dispatches its embedded CLI.
   */
  readonly entrypoint: string | undefined;
}

/**
 * How children such as `acp-mcp-bridge` run this install's CLI. Compiled Bun points `argv[1]` at an
 * embedded virtual entrypoint, so callers must not assemble `execPath` plus `argv[1]` themselves.
 */
export const resolveSelfInvocation = Effect.fn("bunRuntime.resolveSelfInvocation")(function* () {
  const command = yield* HostProcess.ExecutablePath;
  if (yield* HostProcess.IsExecutable)
    return { command, entrypoint: undefined } satisfies SelfInvocation;
  const path = yield* Path.Path;
  const entry = (yield* HostProcess.Arguments)[1];
  // Children spawn from their own working directory, so the script path must be absolute.
  return {
    command,
    entrypoint: entry === undefined ? undefined : path.resolve(entry),
  } satisfies SelfInvocation;
});

/** `[entrypoint?, ...args]`: the argv that runs `args` against this T3 install. */
export const selfInvocationArgs = (
  invocation: SelfInvocation,
  args: ReadonlyArray<string>,
): ReadonlyArray<string> =>
  invocation.entrypoint === undefined ? args : [invocation.entrypoint, ...args];

/** A standalone T3 binary runs its embedded CLI, regardless of script arguments. */
export const resolveBunExecutable = Effect.fn("bunRuntime.resolveBunExecutable")(function* (
  feature: typeof BunRuntimeFeature.Type,
  environment?: NodeJS.ProcessEnv,
) {
  const executablePath = yield* HostProcess.ExecutablePath;
  if (!(yield* HostProcess.IsExecutable)) return executablePath;

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = environment ?? (yield* HostProcess.Environment);
  const bundledRuntime = path.join(path.dirname(executablePath), "runtime", "bun");
  const candidates = env.IGLO_CODE_BUN_EXECUTABLE
    ? [env.IGLO_CODE_BUN_EXECUTABLE]
    : (yield* fs
          .exists(bundledRuntime)
          .pipe(Effect.mapError((cause) => new BunRuntimeUnavailableError({ feature, cause }))))
      ? [bundledRuntime]
      : yield* resolveCommandPaths("bun", { env, until: () => false });
  const hostInfo = yield* fs.stat(executablePath).pipe(Effect.option);
  let bunPath: string | undefined;
  for (const candidate of candidates) {
    const candidatePath = path.resolve(candidate);
    // A launcher or symlink named bun must not point back at the standalone app.
    const resolvedPath = yield* fs
      .realPath(candidatePath)
      .pipe(Effect.mapError((cause) => new BunRuntimeUnavailableError({ feature, cause })));
    if (resolvedPath === executablePath) continue;
    // A hardlink to the standalone binary is the app itself, not Bun.
    const bunInfo = yield* fs.stat(candidatePath).pipe(Effect.option);
    if (
      Option.isSome(hostInfo) &&
      Option.isSome(bunInfo) &&
      hostInfo.value.dev === bunInfo.value.dev &&
      Option.isSome(hostInfo.value.ino) &&
      Option.isSome(bunInfo.value.ino) &&
      hostInfo.value.ino.value > 0n &&
      hostInfo.value.ino.value === bunInfo.value.ino.value
    ) {
      continue;
    }
    bunPath = candidatePath;
    break;
  }
  if (bunPath === undefined) return yield* new BunRuntimeUnavailableError({ feature });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const version = yield* spawner
    .string(
      ChildProcess.make(bunPath, ["-p", "process.versions.bun ?? ''"], {
        env,
        extendEnv: false,
      }),
    )
    .pipe(Effect.mapError((cause) => new BunRuntimeUnavailableError({ feature, cause })));
  if (!isSupportedBunVersion(version.trim()))
    return yield* new BunRuntimeUnavailableError({ feature });
  return bunPath;
});
