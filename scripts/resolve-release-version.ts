#!/usr/bin/env bun

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

const ServerPackageJsonSchema = Schema.Struct({
  version: Schema.NonEmptyString,
});

class MajorReleaseRequestError extends Schema.TaggedError<MajorReleaseRequestError>()(
  "MajorReleaseRequestError",
  { message: Schema.String },
) {}

class InvalidServerPackageVersionError extends Schema.TaggedError<InvalidServerPackageVersionError>()(
  "InvalidServerPackageVersionError",
  {
    version: Schema.String,
  },
) {
  override get message(): string {
    return `Invalid server package version '${this.version}'.`;
  }
}

class ReleaseServerPackageError extends Schema.TaggedError<ReleaseServerPackageError>()(
  "ReleaseServerPackageError",
  {
    operation: Schema.Literals(["read", "decode"]),
    packageJsonPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} server package metadata at ${this.packageJsonPath}.`;
  }
}

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);
const decodeServerPackageJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ServerPackageJsonSchema),
);

export const releaseVersionFlags = {
  bump: Flag.Literals("bump", ["patch", "minor", "major"]).pipe(
    Flag.withDescription(
      "Patch for fixes, minor for new capabilities or breaking changes, major by owner request only.",
    ),
  ),
  ownerRequestedMajor: Flag.Boolean("owner-requested-major").pipe(
    Flag.withDescription("Confirm the owner explicitly requested a major bump for this release."),
    Flag.withDefault(false),
  ),
  root: Flag.String("root").pipe(
    Flag.withDescription("Workspace root used to resolve apps/server/package.json."),
    Flag.optional,
  ),
};

export const resolveReleaseVersion = Effect.fn("resolveReleaseVersion")(function* ({
  bump,
  ownerRequestedMajor,
  root,
}: Command.Command.Config.Infer<typeof releaseVersionFlags>) {
  if ((bump === "major") !== ownerRequestedMajor) {
    return yield* new MajorReleaseRequestError({
      message:
        "Use --bump major with --owner-requested-major only when the owner explicitly requests it for this release. Breaking changes normally use --bump minor.",
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspaceRoot = Option.isSome(root) ? path.resolve(root.value) : yield* RepoRoot;
  const packageJsonPath = path.join(workspaceRoot, "apps/server/package.json");
  const packageJsonSource = yield* fs.readFileString(packageJsonPath).pipe(
    Effect.mapError(
      (cause) =>
        new ReleaseServerPackageError({
          operation: "read",
          packageJsonPath,
          cause,
        }),
    ),
  );
  const packageJson = yield* decodeServerPackageJson(packageJsonSource).pipe(
    Effect.mapError(
      (cause) =>
        new ReleaseServerPackageError({
          operation: "decode",
          packageJsonPath,
          cause,
        }),
    ),
  );
  const { version } = packageJson;
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.replace(/[-+].*$/, ""));
  if (!match) return yield* new InvalidServerPackageVersionError({ version });

  const [, major, minor, patch] = match;
  switch (bump) {
    case "major":
      return `${Number(major) + 1}.0.0`;
    case "minor":
      return `${major}.${Number(minor) + 1}.0`;
    case "patch":
      return `${major}.${minor}.${Number(patch) + 1}`;
  }
});

const command = Command.make("resolve-release-version", releaseVersionFlags, (options) =>
  resolveReleaseVersion(options).pipe(Effect.flatMap((version) => Console.log(version))),
).pipe(
  Command.withDescription("Print the next stable iglo.code version without editing manifests."),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
