import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

type BuildPlatform = "mac" | "linux" | "win";
type BuildArch = "arm64" | "x64";

export const STAGE_INSTALL_ARGS = ["install", "--prod"] as const;

/** Select the file finder binaries for the archive's platform and architecture. */
export function resolveFffNativeDependencies(
  platform: BuildPlatform,
  arch: BuildArch,
  version: string,
): Record<string, string> {
  const hostOs = platform === "mac" ? "darwin" : platform === "win" ? "win32" : "linux";
  const suffixes = platform === "linux" ? [`${arch}-gnu`, `${arch}-musl`] : [arch];
  return Object.fromEntries(
    suffixes.map((suffix) => [`@ff-labs/fff-bin-${hostOs}-${suffix}`, version]),
  );
}

/** Keep pnpm's optional native dependencies aligned with the archive's target. */
export function createStageWorkspaceConfig(input: {
  readonly platform: BuildPlatform;
  readonly arch: BuildArch;
  readonly allowBuilds?: Record<string, boolean>;
  readonly patchedDependencies?: Record<string, string>;
  readonly overrides?: Record<string, string>;
}) {
  const { platform, arch, allowBuilds, patchedDependencies, overrides } = input;
  const hostOs = platform === "mac" ? "darwin" : platform === "win" ? "win32" : "linux";
  return {
    supportedArchitectures: {
      os: [hostOs],
      cpu: [arch],
      ...(platform === "linux" ? { libc: ["glibc"] } : {}),
    },
    ...(allowBuilds && Object.keys(allowBuilds).length > 0 ? { allowBuilds } : {}),
    ...(patchedDependencies && Object.keys(patchedDependencies).length > 0
      ? { patchedDependencies }
      : {}),
    ...(overrides && Object.keys(overrides).length > 0 ? { overrides } : {}),
  };
}

/** Stage only patches for dependency roots carried by the archive. */
export function createStagePatchedDependencies(
  patchedDependencies: Record<string, string>,
  dependencies: Record<string, unknown>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(patchedDependencies).filter(([patchKey]) => {
      const versionSeparator = patchKey.lastIndexOf("@");
      const name = versionSeparator > 0 ? patchKey.slice(0, versionSeparator) : patchKey;
      return Object.hasOwn(dependencies, name);
    }),
  );
}

// ONNX ships every platform's native binding in one package; keep only the archive target's.
export const pruneOnnxBindings = Effect.fn("pruneOnnxBindings")(function* (
  stageDir: string,
  platform: BuildPlatform,
  arch: BuildArch,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bin = path.join(stageDir, "node_modules/onnxruntime-node/bin/napi-v6");
  const { os, cpu } = createStageWorkspaceConfig({ platform, arch }).supportedArchitectures;
  for (const system of yield* fs.readDirectory(bin)) {
    const dir = path.join(bin, system);
    if (!(os as ReadonlyArray<string>).includes(system)) {
      yield* fs.remove(dir, { recursive: true });
      continue;
    }
    for (const machine of yield* fs.readDirectory(dir)) {
      if (!(cpu as ReadonlyArray<string>).includes(machine))
        yield* fs.remove(path.join(dir, machine), { recursive: true });
    }
  }
});

// Bun resolves the Cursor SDK's "bun" export to dist/bundled, where upstream's Node build loads
// dist/cjs. The npm package repeats the same code for both other module formats.
export const pruneCursorSdkBuilds = Effect.fn("pruneCursorSdkBuilds")(function* (stageDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dist = path.join(stageDir, "node_modules/@cursor/sdk/dist");
  if (!(yield* fs.exists(path.join(dist, "bundled/index.js")))) return;
  for (const build of ["cjs", "esm"]) {
    yield* fs.remove(path.join(dist, build), { recursive: true, force: true });
  }
});
