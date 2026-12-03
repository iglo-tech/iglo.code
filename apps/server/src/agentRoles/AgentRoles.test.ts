// @effect-diagnostics nodeBuiltinImport:off - test fixture paths.
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentRoles from "./AgentRoles.ts";

const appProject = ProjectId.make("project:app");
const otherProject = ProjectId.make("project:other");
const projectRows = {
  [appProject]: { projectId: appProject, title: "App", workspaceRoot: "/work/app" },
  [otherProject]: { projectId: otherProject, title: "Other", workspaceRoot: "/work/other" },
} as Record<string, ProjectStore.ProjectRow>;

const roleFile = (name: string, scope: string, goal: string) =>
  [
    "---",
    `name: ${name}`,
    `description: Handles ${name} work.`,
    `scope: ${scope}`,
    "allowed: []",
    `registry: ./${name}.registry.md`,
    "---",
    goal,
    "",
    "## Closing a round",
    "",
    "Update the registry.",
    "",
  ].join("\n");

const withRoles = <A, E>(
  body: (input: {
    readonly dir: string;
    readonly reads: () => number;
  }) => Effect.Effect<
    A,
    E,
    AgentRoles.AgentRoles | ServerSettings.ServerSettingsService | FileSystem.FileSystem
  >,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "agent-roles-" });
    let reads = 0;
    const countingFileSystem = FileSystem.FileSystem.of({
      ...fileSystem,
      readFileString: (path, encoding) => {
        reads += 1;
        return fileSystem.readFileString(path, encoding);
      },
    });
    const layer = AgentRoles.layer.pipe(
      Layer.provideMerge(
        ServerSettings.ServerSettingsService.layerTest({
          forkRolesDirectory: NodePath.join(dir, "roles"),
          forkUserProfilePath: NodePath.join(dir, "profile.md"),
        }),
      ),
      Layer.provide(
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: (projectId) => Effect.succeed(Option.fromNullishOr(projectRows[projectId])),
        }),
      ),
      Layer.provide(Layer.succeed(HostProcess.HomeDirectory)(dir)),
      Layer.provideMerge(Layer.succeed(FileSystem.FileSystem)(countingFileSystem)),
    );
    yield* fileSystem.makeDirectory(NodePath.join(dir, "roles"));
    return yield* body({ dir, reads: () => reads }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("lists valid roles and reports the files that cannot load", () =>
  withRoles(({ dir }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const roles = yield* AgentRoles.AgentRoles;
      const rolesDir = NodePath.join(dir, "roles");
      yield* fileSystem.writeFileString(
        NodePath.join(rolesDir, "reviewer.md"),
        roleFile("reviewer", "/work/app", "Review."),
      );
      yield* fileSystem.writeFileString(NodePath.join(rolesDir, "broken.md"), "no frontmatter");
      yield* fileSystem.writeFileString(NodePath.join(rolesDir, "notes.txt"), "ignored");

      const listed = yield* roles.list;
      assert.deepEqual(
        listed.roles.map((role) => [role.name, role.registry]),
        [["reviewer", NodePath.join(rolesDir, "reviewer.registry.md")]],
      );
      assert.deepEqual(
        listed.problems.map((problem) => NodePath.basename(problem.file)),
        ["broken.md"],
      );
      assert.strictEqual(listed.rolesDirectory.status, "invalid");
      assert.strictEqual(listed.profile.status, "missing");
    }),
  ),
);

it.effect("refuses a binding outside the role scope and an unset roles folder", () =>
  withRoles(({ dir }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const roles = yield* AgentRoles.AgentRoles;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* fileSystem.writeFileString(
        NodePath.join(dir, "roles", "reviewer.md"),
        roleFile("reviewer", "/work/app", "Review."),
      );

      const inScope = yield* roles.checkBinding({ roleName: "reviewer", projectId: appProject });
      assert.strictEqual(inScope.summary.name, "reviewer");
      const outside = yield* roles
        .checkBinding({ roleName: "reviewer", projectId: otherProject })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(outside));
      if (Result.isFailure(outside)) assert.include(outside.failure.message, "outside that scope");
      const missing = yield* roles
        .checkBinding({ roleName: "writer", projectId: appProject })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(missing));
      if (Result.isFailure(missing)) assert.include(missing.failure.message, 'No role "writer"');

      yield* settings.updateSettings({ forkRolesDirectory: "" });
      const off = yield* roles
        .checkBinding({ roleName: "reviewer", projectId: appProject })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(off));
      assert.strictEqual((yield* roles.list).rolesDirectory.status, "unset");
    }),
  ),
);

it.effect(
  "composes the profile with only the bound role and rereads a file only once it changes",
  () =>
    withRoles(({ dir, reads }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const roles = yield* AgentRoles.AgentRoles;
        const rolesDir = NodePath.join(dir, "roles");
        yield* fileSystem.writeFileString(NodePath.join(dir, "profile.md"), "Call me Sam.");
        yield* fileSystem.writeFileString(
          NodePath.join(rolesDir, "reviewer.md"),
          roleFile("reviewer", '"*"', "REVIEWER-GOAL"),
        );
        yield* fileSystem.writeFileString(
          NodePath.join(rolesDir, "writer.md"),
          roleFile("writer", '"*"', "WRITER-GOAL"),
        );

        const reviewer = yield* roles.instructionsFor({
          roleName: "reviewer",
          projectId: appProject,
        });
        assert.include(reviewer, "<user_profile>\nCall me Sam.\n</user_profile>");
        assert.include(reviewer, "REVIEWER-GOAL");
        assert.notInclude(reviewer, "WRITER-GOAL");
        const writer = yield* roles.instructionsFor({ roleName: "writer", projectId: appProject });
        assert.include(writer, "WRITER-GOAL");
        assert.notInclude(writer, "REVIEWER-GOAL");

        // Later turns stat the files but do not read them again.
        const readsAfterFirstTurns = reads();
        yield* roles.instructionsFor({ roleName: "reviewer", projectId: appProject });
        yield* roles.instructionsFor({ roleName: "writer", projectId: appProject });
        assert.strictEqual(reads(), readsAfterFirstTurns);

        yield* fileSystem.writeFileString(
          NodePath.join(rolesDir, "reviewer.md"),
          roleFile("reviewer", '"*"', "REVIEWER-GOAL-REVISED"),
        );
        const revised = yield* roles.instructionsFor({
          roleName: "reviewer",
          projectId: appProject,
        });
        assert.include(revised, "REVIEWER-GOAL-REVISED");

        // Profile and role together stay under the per-turn cap.
        yield* fileSystem.writeFileString(NodePath.join(dir, "profile.md"), "p".repeat(9000));
        yield* fileSystem.writeFileString(
          NodePath.join(rolesDir, "writer.md"),
          roleFile("writer", '"*"', "w".repeat(9000)),
        );
        const oversized = yield* roles
          .instructionsFor({ roleName: "writer", projectId: appProject })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(oversized));
        if (Result.isFailure(oversized)) assert.include(oversized.failure.message, "under 16 KB");

        yield* fileSystem.remove(NodePath.join(dir, "profile.md"));
        const noProfile = yield* roles
          .instructionsFor({ roleName: "reviewer", projectId: appProject })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(noProfile));
      }),
    ),
);
