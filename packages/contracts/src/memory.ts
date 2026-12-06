import * as Schema from "effect/Schema";

import { ProjectId } from "./baseSchemas.ts";

/** Oldest `iglo.memory` whose argv and JSON this server speaks. */
export const MEMORY_CLI_MINIMUM_VERSION = "0.2.0";
export const MEMORY_CLI_RESPONSE_VERSION = 3;

/** Where the binary iglo.code runs came from: `memory.binaryPath`, its managed copy, or `PATH`. */
export const MemoryBinarySource = Schema.Literals(["settings", "managed", "path", "none"]);
export type MemoryBinarySource = typeof MemoryBinarySource.Type;

/** The OpenRouter key iglo.code passes; with `none` the CLI reads its own credentials file. */
export const MemoryKeySource = Schema.Literals(["own", "cloudSpeech", "none"]);
export type MemoryKeySource = typeof MemoryKeySource.Type;

/** The managed copy iglo.code installs under its home; `unsupported` means no release fits this host. */
export const MemoryInstallState = Schema.Literals([
  "unsupported",
  "notInstalled",
  "installing",
  "installed",
]);
export type MemoryInstallState = typeof MemoryInstallState.Type;

export const MemoryInstallPhase = Schema.Literals(["resolving", "downloading", "verifying"]);
export type MemoryInstallPhase = typeof MemoryInstallPhase.Type;

/** What the managed installer knows; `MemoryEnvironmentStatus.install` adds the `managedInstall` setting. */
export const MemoryManagedInstallStatus = Schema.Struct({
  state: MemoryInstallState,
  /** Set only while `state` is `installing`. */
  phase: Schema.NullOr(MemoryInstallPhase),
  /** The active managed version, kept through an update until the new one passes its check. */
  version: Schema.NullOr(Schema.String),
  /** The newest release the last lookup found. */
  latestVersion: Schema.NullOr(Schema.String),
  updateAvailable: Schema.Boolean,
  downloadedBytes: Schema.Number,
  totalBytes: Schema.NullOr(Schema.Number),
  platform: Schema.Struct({
    /** The release asset this host takes, such as `darwin-arm64`. */
    target: Schema.NullOr(Schema.String),
    unsupportedReason: Schema.NullOr(Schema.String),
  }),
  /** Why the last install, update, or removal failed; the next success clears it. */
  lastError: Schema.NullOr(Schema.String),
});
export type MemoryManagedInstallStatus = typeof MemoryManagedInstallStatus.Type;

export const MemoryEnvironmentStatus = Schema.Struct({
  enabled: Schema.Boolean,
  binary: Schema.Struct({
    source: MemoryBinarySource,
    path: Schema.NullOr(Schema.String),
    version: Schema.NullOr(Schema.String),
    compatible: Schema.Boolean,
  }),
  keySource: MemoryKeySource,
  /** The last failed CLI run on this environment; a later success clears it. */
  lastError: Schema.NullOr(Schema.Struct({ code: Schema.String, message: Schema.String })),
  install: Schema.Struct({
    /** The `memory.managedInstall` setting: iglo.code installs and updates its own copy. */
    managed: Schema.Boolean,
    ...MemoryManagedInstallStatus.fields,
  }),
});
export type MemoryEnvironmentStatus = typeof MemoryEnvironmentStatus.Type;

export const MemoryInitProjectInput = Schema.Struct({ projectId: ProjectId });
export type MemoryInitProjectInput = typeof MemoryInitProjectInput.Type;

/** Whether the project's repository has `.agent/memory.json`; the CLI looks at the enclosing git root. */
export const MemoryProjectStatus = Schema.Struct({ initialized: Schema.Boolean });
export type MemoryProjectStatus = typeof MemoryProjectStatus.Type;

export const MemoryInitProjectResult = Schema.Struct({
  project: Schema.String,
  /** Repository-relative paths `init` manages that are there to commit. */
  files: Schema.Array(Schema.String),
});
export type MemoryInitProjectResult = typeof MemoryInitProjectResult.Type;

/** A managed install, update, or removal this environment refused to start. */
export class MemoryInstallError extends Schema.TaggedError<MemoryInstallError>()(
  "MemoryInstallError",
  {
    operation: Schema.Literals(["install", "update", "remove"]),
    detail: Schema.String,
  },
) {
  override get message() {
    return this.detail;
  }
}

export class MemoryNotEnabled extends Schema.TaggedError<MemoryNotEnabled>()("MemoryNotEnabled", {
  reason: Schema.Literals(["disabled", "projectDisabled", "projectNotInitialized"]),
}) {
  override get message() {
    switch (this.reason) {
      case "disabled":
        return "Memory is turned off in Settings → Memory.";
      case "projectDisabled":
        return "Memory is turned off for this project.";
      case "projectNotInitialized":
        return "This project has no .agent/memory.json. Enable memory for it in Settings → Memory.";
    }
  }
}

export class MemoryBinaryNotFound extends Schema.TaggedError<MemoryBinaryNotFound>()(
  "MemoryBinaryNotFound",
  {
    source: Schema.Literals(["settings", "path"]),
    path: Schema.optionalKey(Schema.String),
  },
) {
  override get message() {
    return this.source === "settings"
      ? `iglo.memory was not found at ${this.path ?? "the configured path"}.`
      : "iglo.memory is not installed on this environment.";
  }
}

export class MemoryCliIncompatible extends Schema.TaggedError<MemoryCliIncompatible>()(
  "MemoryCliIncompatible",
  {
    reason: Schema.Literals(["version", "responseVersion"]),
    version: Schema.NullOr(Schema.String),
    minimumVersion: Schema.String,
  },
) {
  override get message() {
    return this.reason === "version"
      ? `iglo.memory ${this.version ?? "of an unknown version"} is too old; ${this.minimumVersion} or newer is required.`
      : "iglo.memory answered in a format this server does not read. Update iglo.code or iglo.memory.";
  }
}

/** An error the CLI reported in its `{"error": …}` JSON. */
export class MemoryCliError extends Schema.TaggedError<MemoryCliError>()("MemoryCliError", {
  code: Schema.String,
  message: Schema.String,
  action: Schema.String,
  retryable: Schema.Boolean,
  retryAfterSeconds: Schema.optionalKey(Schema.Number),
}) {}

/** The CLI could not run to an answer: it did not start, timed out, or printed no usable JSON. */
export class MemoryCliProcessError extends Schema.TaggedError<MemoryCliProcessError>()(
  "MemoryCliProcessError",
  {
    reason: Schema.Literals(["spawn", "timeout", "outputLimit", "invalidOutput"]),
  },
) {
  override get message() {
    switch (this.reason) {
      case "spawn":
        return "iglo.memory could not be started.";
      case "timeout":
        return "iglo.memory did not answer in time.";
      case "outputLimit":
        return "iglo.memory printed more output than this server reads.";
      case "invalidOutput":
        return "iglo.memory printed output this server could not read.";
    }
  }
}

export class MemoryWorkspaceNotFound extends Schema.TaggedError<MemoryWorkspaceNotFound>()(
  "MemoryWorkspaceNotFound",
  {
    kind: Schema.Literals(["thread", "project"]),
    id: Schema.String,
  },
) {
  override get message() {
    return this.kind === "thread"
      ? "This thread or its project no longer exists."
      : "This project no longer exists.";
  }
}

/** The configured OpenRouter key names a secret that cannot be read. */
export class MemoryKeyUnavailable extends Schema.TaggedError<MemoryKeyUnavailable>()(
  "MemoryKeyUnavailable",
  { keySource: Schema.Literals(["own", "cloudSpeech"]) },
) {
  override get message() {
    return "The OpenRouter key for memory names a secret that cannot be read.";
  }
}

export const MemoryError = Schema.Union([
  MemoryNotEnabled,
  MemoryBinaryNotFound,
  MemoryCliIncompatible,
  MemoryCliError,
  MemoryCliProcessError,
  MemoryWorkspaceNotFound,
  MemoryKeyUnavailable,
]);
export type MemoryError = typeof MemoryError.Type;
