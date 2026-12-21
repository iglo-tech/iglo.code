// oxlint-disable t3code/no-global-process-runtime -- This speech subprocess loads its own native library outside Effect.
const { createRequire } = await import("node:module");
const { existsSync } = await import("node:fs");
const { dirname, join } = await import("node:path");
const { fileURLToPath } = await import("node:url");
// Bun lacks module.findPackageJSON.
const findPackageJSON = (name, base) => {
  for (let dir = dirname(fileURLToPath(base)); ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name, "package.json");
    if (existsSync(candidate)) return candidate;
    if (dirname(dir) === dir) return undefined;
  }
};
// oxlint-disable-next-line no-unused-vars -- The dictation and discovery scripts call this in the same process.
const loadSpeechModule = async (moduleUrl) => {
  let speech;
  if (moduleUrl) speech = await import(moduleUrl);
  else {
    const packagePath = findPackageJSON("transcribe-cpp", baseUrl);
    if (!packagePath) throw new Error("The native speech package is unavailable.");
    speech = createRequire(packagePath)(join(dirname(packagePath), "dist/index.js"));
  }
  if (process.versions.electron && !process.env.TRANSCRIBE_LIBRARY) {
    const directory = speech.artifactDir();
    const unpacked = directory.replace(/\.asar([\\/])/g, ".asar.unpacked$1");
    // Koffi opens native libraries outside Electron's ASAR-aware filesystem.
    if (unpacked !== directory)
      process.env.TRANSCRIBE_LIBRARY = join(
        unpacked,
        process.platform === "win32"
          ? "transcribe.dll"
          : process.platform === "darwin"
            ? "libtranscribe.dylib"
            : "libtranscribe.so",
      );
  }
  return speech;
};
