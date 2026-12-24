import {
  requiredScopesForServerSettingsPatch,
  type MemorySettings,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";

type MemoryPatch = NonNullable<ServerSettingsPatch["memory"]>;

/**
 * A `memory` patch holding only the keys that differ from `current`, or null when none do.
 * Echoing `binaryPath` or `managedInstall` would make the save need `providers:manage`.
 */
export function memorySettingsPatch(
  current: MemorySettings,
  changes: MemoryPatch,
): ServerSettingsPatch | null {
  const changed = Object.fromEntries(
    Object.entries(changes).filter(
      ([key, value]) =>
        value !== undefined &&
        JSON.stringify(value) !== JSON.stringify(current[key as keyof MemorySettings]),
    ),
  ) as MemoryPatch;
  return Object.keys(changed).length === 0 ? null : { memory: changed };
}

/** A whole override entry, as the server stores it, with only `memoryEnabled` changed. */
export function projectMemoryOverridePatch(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectId: ProjectId,
  enabled: boolean,
): ServerSettingsPatch {
  return {
    projectSettingsOverrides: {
      [projectId]: { ...settings.projectSettingsOverrides[projectId], memoryEnabled: enabled },
    },
  };
}

/**
 * The scopes the override write needs that `hasScope` lacks. The whole entry goes back, so
 * scripts, MCP server commands, or secret references already in it raise what it needs.
 */
export function projectMemoryOverrideMissingScopes(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectId: ProjectId,
  enabled: boolean,
  hasScope: (scope: AuthEnvironmentScope) => boolean,
): ReadonlyArray<AuthEnvironmentScope> {
  return requiredScopesForServerSettingsPatch(
    projectMemoryOverridePatch(settings, projectId, enabled),
  ).filter((scope) => !hasScope(scope));
}

export type ProjectMemoryState =
  /** The environment predates memory. */
  | "unsupported"
  | "loading"
  /** `memory.enabled` is off for the whole environment. */
  | "off"
  /** The project override turns memory off. */
  | "disabled"
  /** The repository has no `.agent/memory.json` yet. */
  | "notInitialized"
  | "enabled";

export function projectMemoryState(input: {
  readonly supported: boolean;
  readonly settings: Pick<ServerSettings, "memory" | "projectSettingsOverrides"> | null;
  readonly projectId: ProjectId;
  readonly initialized: boolean | null;
}): ProjectMemoryState {
  if (!input.supported) return "unsupported";
  if (input.settings === null) return "loading";
  if (input.settings.projectSettingsOverrides[input.projectId]?.memoryEnabled === false) {
    return "disabled";
  }
  if (input.initialized === null) return "loading";
  if (!input.initialized) return "notInitialized";
  return input.settings.memory.enabled ? "enabled" : "off";
}

export type EnableProjectMemoryResult =
  | { readonly ok: true; readonly initializedFiles: ReadonlyArray<string> | null }
  | { readonly ok: false; readonly step: "settings" | "init"; readonly message: string };

/**
 * Clears a `memoryEnabled: false` override, then sets the repository up when it has no
 * `.agent/memory.json`. `initializedFiles` lists what `init` left there to commit.
 */
export async function enableProjectMemory(input: {
  readonly disabledByOverride: boolean;
  readonly initialized: boolean;
  readonly writeOverride: () => Promise<
    { readonly ok: true } | { readonly ok: false; readonly message: string }
  >;
  readonly initProject: () => Promise<
    | { readonly ok: true; readonly files: ReadonlyArray<string> }
    | { readonly ok: false; readonly message: string }
  >;
}): Promise<EnableProjectMemoryResult> {
  if (input.disabledByOverride) {
    const saved = await input.writeOverride();
    if (!saved.ok) return { ok: false, step: "settings", message: saved.message };
  }
  if (input.initialized) return { ok: true, initializedFiles: null };
  const result = await input.initProject();
  if (!result.ok) return { ok: false, step: "init", message: result.message };
  return { ok: true, initializedFiles: result.files };
}
