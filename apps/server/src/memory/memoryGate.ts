import type { MemoryNotEnabled } from "@t3tools/contracts/memory";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const MEMORY_CONFIG_PATH = ".agent/memory.json";

/** Where the CLI keeps `.agent/memory.json`: the nearest enclosing `.git` (dir or gitfile), else the workspace. */
export const memoryRootOf = Effect.fn("memoryRootOf")(function* (cwd: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = cwd;
  for (;;) {
    const isRoot = yield* fileSystem
      .exists(path.join(current, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (isRoot) return current;
    const parent = path.dirname(current);
    if (parent === current) return cwd;
    current = parent;
  }
});

/**
 * Why memory is off for a thread's checkout, or null when it is on: on here, not turned off for
 * the project, and the checkout's repository has `.agent/memory.json`. Tool calls and session
 * capabilities read the same gate.
 */
export const memoryDisabledReason = Effect.fn("memoryDisabledReason")(function* (
  settings: ServerSettings,
  workspace: { readonly projectId: ProjectId; readonly cwd: string },
) {
  if (!settings.memory.enabled) return "disabled" satisfies MemoryNotEnabled["reason"];
  if (settings.projectSettingsOverrides[workspace.projectId]?.memoryEnabled === false) {
    return "projectDisabled" satisfies MemoryNotEnabled["reason"];
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* memoryRootOf(workspace.cwd);
  const configured = yield* fileSystem
    .exists(path.join(root, MEMORY_CONFIG_PATH))
    .pipe(Effect.orElseSucceed(() => false));
  return configured ? null : ("projectNotInitialized" satisfies MemoryNotEnabled["reason"]);
});
