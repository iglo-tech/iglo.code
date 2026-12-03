// @effect-diagnostics nodeBuiltinImport:off - pure path math on user-supplied strings.
import * as NodePath from "node:path";

import {
  type AgentRoleFileProblem,
  AgentRolesError,
  type AgentRolesListResult,
  type AgentRoleSourceStatus,
  type ProjectId,
} from "@t3tools/contracts";
import { AGENT_ROLE_INSTRUCTIONS_MAX_BYTES } from "@t3tools/provider-core/server/agentRoleInstructions";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  AGENT_ROLE_FILE_MAX_BYTES,
  agentRoleScopeAllows,
  composeAgentRoleInstructions,
  type ParseAgentRoleResult,
  parseAgentRoleFile,
  type ParsedAgentRole,
} from "./agentRoleFile.ts";

const ROLE_FILE_SUFFIX = ".md";
/** A folder of roles is read by people; past this many files something else is in it. */
const MAX_ROLE_FILES = 200;

export interface AgentRolesShape {
  /** Every role file in the roles folder, with what is wrong with the ones that do not load. */
  readonly list: Effect.Effect<AgentRolesListResult, AgentRolesError>;
  /** Fails unless the role loads and its `scope` covers the project. */
  readonly checkBinding: (input: {
    readonly roleName: string;
    readonly projectId: ProjectId;
  }) => Effect.Effect<ParsedAgentRole, AgentRolesError>;
  /** The profile and role block for a thread's sessions; fails when the bound role cannot load. */
  readonly instructionsFor: (input: {
    readonly roleName: string;
    readonly projectId: ProjectId;
  }) => Effect.Effect<string, AgentRolesError>;
}

export class AgentRoles extends Context.Service<AgentRoles, AgentRolesShape>()(
  "t3/agentRoles/AgentRoles",
) {}

type CachedRead =
  | { readonly kind: "missing" }
  | { readonly kind: "invalid"; readonly message: string }
  | { readonly kind: "text"; readonly text: string };

interface CacheEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly value: CachedRead;
  role?: ParseAgentRoleResult;
}

const rolesError = (message: string) => new AgentRolesError({ message });

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  // Keyed by path; a turn costs one stat per file, and only a changed file is read again.
  const cache = new Map<string, CacheEntry>();

  const resolvePath = (value: string) =>
    value === "" ? "" : NodePath.resolve(expandHomePath(value, homeDirectory));

  const readCached = Effect.fn("AgentRoles.readCached")(function* (path: string) {
    const info = yield* fileSystem.stat(path).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") {
      cache.delete(path);
      return {
        mtimeMs: 0,
        size: 0,
        value: { kind: "missing" } as const,
      } satisfies CacheEntry;
    }
    const mtimeMs = Option.match(info.value.mtime, {
      onNone: () => 0,
      onSome: (date) => date.getTime(),
    });
    const size = Number(info.value.size);
    const cached = cache.get(path);
    if (cached !== undefined && cached.mtimeMs === mtimeMs && cached.size === size) return cached;
    const value: CachedRead =
      size > AGENT_ROLE_FILE_MAX_BYTES
        ? {
            kind: "invalid",
            message: `The file is ${Math.ceil(size / 1024)} KB; the limit is ${AGENT_ROLE_FILE_MAX_BYTES / 1024} KB.`,
          }
        : yield* fileSystem.readFileString(path).pipe(
            Effect.map((text): CachedRead => ({ kind: "text", text })),
            Effect.catch((error) =>
              Effect.succeed<CachedRead>({ kind: "invalid", message: error.message }),
            ),
          );
    const entry: CacheEntry = { mtimeMs, size, value };
    cache.set(path, entry);
    return entry;
  });

  const loadRole = Effect.fn("AgentRoles.loadRole")(function* (file: string) {
    const entry = yield* readCached(file);
    if (entry.value.kind === "missing") return undefined;
    if (entry.value.kind === "invalid") {
      return { ok: false, message: entry.value.message } satisfies ParseAgentRoleResult;
    }
    if (entry.role === undefined) {
      entry.role = parseAgentRoleFile({ file, text: entry.value.text, homeDirectory });
    }
    return entry.role;
  });

  const paths = settings.getSettings.pipe(
    Effect.map((current) => ({
      rolesDirectory: resolvePath(current.forkRolesDirectory),
      profilePath: resolvePath(current.forkUserProfilePath),
    })),
    Effect.mapError(() => rolesError("Couldn't read iglo.code's settings.")),
  );

  const readProfile = Effect.fn("AgentRoles.readProfile")(function* (profilePath: string) {
    if (profilePath === "") return { status: "unset" as AgentRoleSourceStatus, text: null };
    const entry = yield* readCached(profilePath);
    switch (entry.value.kind) {
      case "missing":
        return {
          status: "missing" as AgentRoleSourceStatus,
          text: null,
          message: "No file at this path.",
        };
      case "invalid":
        return {
          status: "invalid" as AgentRoleSourceStatus,
          text: null,
          message: entry.value.message,
        };
      case "text": {
        const text = entry.value.text.trim();
        return { status: "ok" as AgentRoleSourceStatus, text: text === "" ? null : text };
      }
    }
  });

  const roleFile = (rolesDirectory: string, roleName: string) =>
    NodePath.join(rolesDirectory, `${roleName}${ROLE_FILE_SUFFIX}`);

  const requireRole = Effect.fn("AgentRoles.requireRole")(function* (roleName: string) {
    const { rolesDirectory } = yield* paths;
    if (rolesDirectory === "") {
      return yield* rolesError(
        "Agent roles are off: set the roles folder in Settings → Threads → Agent roles first.",
      );
    }
    const file = roleFile(rolesDirectory, roleName);
    const loaded = yield* loadRole(file);
    if (loaded === undefined) {
      return yield* rolesError(`No role "${roleName}": ${file} does not exist.`);
    }
    if (!loaded.ok) {
      return yield* rolesError(`Role "${roleName}" (${file}) is invalid: ${loaded.message}`);
    }
    return loaded.role;
  });

  const checkBinding: AgentRolesShape["checkBinding"] = Effect.fn("AgentRoles.checkBinding")(
    function* (input) {
      const role = yield* requireRole(input.roleName);
      const project = yield* projects.get(input.projectId).pipe(
        Effect.mapError(() => rolesError(`Couldn't read project ${input.projectId}.`)),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(rolesError(`Project ${input.projectId} was not found.`)),
            onSome: Effect.succeed,
          }),
        ),
      );
      if (
        !agentRoleScopeAllows(
          role.summary.scope,
          { id: project.projectId, workspaceRoot: project.workspaceRoot },
          homeDirectory,
        )
      ) {
        return yield* rolesError(
          `Role "${role.summary.name}" is scoped to ${role.summary.scope.join(", ")}; project "${project.title}" (${project.workspaceRoot}) is outside that scope.`,
        );
      }
      return role;
    },
  );

  const instructionsFor: AgentRolesShape["instructionsFor"] = Effect.fn(
    "AgentRoles.instructionsFor",
  )(function* (input) {
    const role = yield* checkBinding(input);
    const { profilePath } = yield* paths;
    const profile = yield* readProfile(profilePath);
    if (profile.status === "missing" || profile.status === "invalid") {
      return yield* rolesError(
        `The user profile (${profilePath}) can't be used: ${profile.message ?? profile.status}`,
      );
    }
    const instructions = composeAgentRoleInstructions({ role, profile: profile.text });
    const bytes = new TextEncoder().encode(instructions).length;
    if (bytes > AGENT_ROLE_INSTRUCTIONS_MAX_BYTES) {
      return yield* rolesError(
        `The profile and role "${role.summary.name}" come to ${Math.ceil(bytes / 1024)} KB; together they must stay under ${AGENT_ROLE_INSTRUCTIONS_MAX_BYTES / 1024} KB.`,
      );
    }
    return instructions;
  });

  const list: AgentRolesShape["list"] = Effect.gen(function* () {
    const { rolesDirectory, profilePath } = yield* paths;
    const profile = yield* readProfile(profilePath);
    const profileState = {
      path: profilePath,
      status: profile.status,
      ...(profile.message === undefined ? {} : { message: profile.message }),
    };
    if (rolesDirectory === "") {
      return {
        rolesDirectory: { path: "", status: "unset" },
        profile: profileState,
        roles: [],
        problems: [],
      } satisfies AgentRolesListResult;
    }
    const names = yield* fileSystem.readDirectory(rolesDirectory).pipe(Effect.option);
    if (Option.isNone(names)) {
      return {
        rolesDirectory: {
          path: rolesDirectory,
          status: "missing",
          message: "No readable folder at this path.",
        },
        profile: profileState,
        roles: [],
        problems: [],
      } satisfies AgentRolesListResult;
    }
    const files = names.value
      .filter((name) => name.endsWith(ROLE_FILE_SUFFIX) && !name.startsWith("."))
      .toSorted()
      .slice(0, MAX_ROLE_FILES)
      .map((name) => NodePath.join(rolesDirectory, name));
    const loaded = yield* Effect.forEach(files, (file) =>
      loadRole(file).pipe(Effect.map((result) => ({ file, result }))),
    );
    const problems: Array<AgentRoleFileProblem> = [];
    const roles = loaded.flatMap(({ file, result }) => {
      if (result === undefined) return [];
      if (!result.ok) {
        problems.push({ file, message: result.message });
        return [];
      }
      return [result.role.summary];
    });
    return {
      rolesDirectory: {
        path: rolesDirectory,
        status: problems.length === 0 ? "ok" : "invalid",
        ...(problems.length === 0
          ? {}
          : {
              message: `${problems.length} role file${problems.length === 1 ? "" : "s"} can't be used.`,
            }),
      },
      profile: profileState,
      roles,
      problems,
    } satisfies AgentRolesListResult;
  }).pipe(Effect.withSpan("AgentRoles.list"));

  return AgentRoles.of({ list, checkBinding, instructionsFor });
});

export const layer = Layer.effect(AgentRoles, make);
