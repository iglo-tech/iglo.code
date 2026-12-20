// oxlint-disable-next-line effecttsgo/node-builtin-import -- Build configs resolve the tag before an Effect runtime exists.
import * as NodeChildProcess from "node:child_process";

export const releasePackageFiles = [
  "apps/server/package.json",
  "apps/web/package.json",
  "packages/contracts/package.json",
] as const;

/**
 * Some source tags predate the manifest bump. Resolve the same version for server and web
 * while allowing release builds to override it with a nightly or preview version.
 */
export function resolveTaggedSourceVersion(repoRoot: string, manifestVersion: string): string {
  const git = (...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: "pipe" });

  try {
    // Release jobs write the version they build into the manifests.
    git("diff", "--quiet", "HEAD", "--", ...releasePackageFiles);
    const stableTags = git("tag", "--points-at", "HEAD")
      .split("\n")
      .filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
    if (stableTags.length === 1) return stableTags[0]!.slice(1);
  } catch {
    // No Git, a source archive, or edited manifests: the manifest is the version.
  }
  return manifestVersion;
}
