// oxlint-disable effecttsgo/node-builtin-import -- resolves disk packages before any Effect runtime loads them.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { resolveHostModuleUrl } from "@t3tools/shared/HostProcess";

/** Bun lacks `module.findPackageJSON`, so walk up `node_modules` from the host module instead. */
export function findPackageJsonPath(name: string, moduleUrl: string): string | undefined {
  const start = NodePath.dirname(NodeURL.fileURLToPath(resolveHostModuleUrl(moduleUrl)));
  for (let dir = start; ; dir = NodePath.dirname(dir)) {
    const candidate = NodePath.join(dir, "node_modules", name, "package.json");
    if (NodeFS.existsSync(candidate)) return candidate;
    if (NodePath.dirname(dir) === dir) return undefined;
  }
}
