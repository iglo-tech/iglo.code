import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import {
  MEMORY_CLI_MINIMUM_VERSION,
  MEMORY_CLI_RESPONSE_VERSION,
  MemoryBinaryNotFound,
  MemoryCliError,
  MemoryCliIncompatible,
  MemoryCliProcessError,
  type MemoryEnvironmentStatus,
  type MemoryInitProjectResult,
  type MemoryProjectStatus,
  MemoryKeyUnavailable,
  type MemoryKeySource,
  MemoryNotEnabled,
  MemoryWorkspaceNotFound,
} from "@t3tools/contracts/memory";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings, ServerSettingsError } from "@t3tools/contracts/settings";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { MemoryBinaryResolver, type ResolvedMemoryBinary } from "./MemoryBinaryResolver.ts";
import { MemoryInstallation } from "./MemoryInstallation.ts";
import { MEMORY_CONFIG_PATH, memoryDisabledReason, memoryRootOf } from "./memoryGate.ts";

const MEMORY_CLI_TIMEOUT = "45 seconds";
const MEMORY_CLI_MAX_STDOUT_BYTES = 1024 * 1024;
/** What `init` creates or edits that a repository keeps under version control. */
const INIT_TRACKED_FILES = [
  MEMORY_CONFIG_PATH,
  ".agent/knowledge/.gitkeep",
  ".agent/decisions/.gitkeep",
  ".gitattributes",
];

/** CLI codes about the environment or account; the rest belong to one call or project. */
const ENVIRONMENT_CLI_CODES: ReadonlySet<string> = new Set([
  "API_KEY_MISSING",
  "API_KEY_REJECTED",
  "CREDENTIALS_INVALID",
  "CREDITS_EXHAUSTED",
  "RATE_LIMITED",
  "PROVIDER_UNAVAILABLE",
  "PROVIDER_TIMEOUT",
  "NETWORK_UNAVAILABLE",
  "TLS_FAILED",
  "MODEL_UNAVAILABLE",
  "SETTING_INVALID",
  "INTERNAL_ERROR",
]);

/** Agents name a thread; Settings names a project. */
export type MemoryTarget = { readonly threadId: ThreadId } | { readonly projectId: ProjectId };

const Passage = {
  passageId: Schema.String,
  source: Schema.String,
  heading: Schema.String,
  startLine: Schema.Number,
  endLine: Schema.Number,
  metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
};

export const MemorySearchOutput = Schema.Struct({
  found: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String),
  confidence: Schema.optionalKey(Schema.String),
  stale: Schema.Boolean,
  results: Schema.Array(Schema.Struct({ ...Passage, snippet: Schema.String })),
});
export type MemorySearchOutput = typeof MemorySearchOutput.Type;

export const MemoryGetOutput = Schema.Struct({
  passages: Schema.Array(Schema.Struct({ ...Passage, text: Schema.String })),
});
export type MemoryGetOutput = typeof MemoryGetOutput.Type;

export const MemoryStatusOutput = Schema.Struct({
  project: Schema.String,
  documents: Schema.Number,
  chunks: Schema.Number,
  index: Schema.Struct({ vectors: Schema.Number, unembedded: Schema.Number }),
  stale: Schema.Boolean,
  credentials: Schema.Struct({ source: Schema.String }),
});
export type MemoryStatusOutput = typeof MemoryStatusOutput.Type;

export const MemoryPrepareOutput = Schema.Struct({
  project: Schema.String,
  documents: Schema.Number,
  chunks: Schema.Number,
  written: Schema.Number,
  removed: Schema.Number,
  skippedDocuments: Schema.Array(Schema.Unknown),
});
export type MemoryPrepareOutput = typeof MemoryPrepareOutput.Type;

const InitOutput = Schema.Struct({ project: Schema.String });
const VersionOutput = Schema.Struct({ version: Schema.String });
const CliErrorOutput = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
    action: Schema.String,
    retryable: Schema.Boolean,
    retryAfterSeconds: Schema.optionalKey(Schema.Number),
  }),
});
const ResponseVersion = Schema.Struct({ responseVersion: Schema.Unknown });
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeCliError = Schema.decodeUnknownOption(CliErrorOutput);
const decodeVersion = Schema.decodeUnknownOption(VersionOutput);
const decodeResponseVersion = Schema.decodeUnknownOption(ResponseVersion);

export type MemoryCliFailure =
  | MemoryBinaryNotFound
  | MemoryCliIncompatible
  | MemoryCliError
  | MemoryCliProcessError
  | MemoryKeyUnavailable;
export type MemoryServiceError =
  | MemoryCliFailure
  | MemoryNotEnabled
  | MemoryWorkspaceNotFound
  | ServerSettingsError;

export class MemoryService extends Context.Service<
  MemoryService,
  {
    readonly getStatus: Effect.Effect<MemoryEnvironmentStatus, ServerSettingsError>;
    /** The current status, then each change to it. */
    readonly streamStatus: Stream.Stream<MemoryEnvironmentStatus, ServerSettingsError>;
    /** Each time memory may have turned on or off for some project: a settings change or an `init`. */
    readonly changes: Stream.Stream<void>;
    /** On here, on for the target's project, and its repository has `.agent/memory.json`. */
    readonly isEnabled: (target: MemoryTarget) => Effect.Effect<boolean>;
    readonly search: (
      target: MemoryTarget,
      input: { readonly query: string; readonly path?: string; readonly limit?: number },
    ) => Effect.Effect<MemorySearchOutput, MemoryServiceError>;
    readonly get: (
      target: MemoryTarget,
      passageIds: ReadonlyArray<string>,
    ) => Effect.Effect<MemoryGetOutput, MemoryServiceError>;
    readonly status: (
      target: MemoryTarget,
    ) => Effect.Effect<MemoryStatusOutput, MemoryServiceError>;
    readonly prepare: (
      target: MemoryTarget,
    ) => Effect.Effect<MemoryPrepareOutput, MemoryServiceError>;
    /** Whether the project's memory root has `.agent/memory.json`, whatever the settings say. */
    readonly projectStatus: (
      projectId: ProjectId,
    ) => Effect.Effect<MemoryProjectStatus, MemoryWorkspaceNotFound>;
    /** Runs `init --no-credentials` at the project root; needs no key and works while memory is off. */
    readonly initProject: (
      projectId: ProjectId,
    ) => Effect.Effect<MemoryInitProjectResult, MemoryServiceError>;
  }
>()("t3/memory/MemoryService") {}

const keySourceOf = (settings: ServerSettings): MemoryKeySource => {
  const { keySource, openrouterApiKey } = settings.memory;
  const value =
    keySource === "cloudSpeech" ? settings.cloudSpeechCredentials.openrouter : openrouterApiKey;
  return value === "" ? "none" : keySource;
};

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettingsService.ServerSettingsService;
  const resolver = yield* SecretResolver.SecretResolver;
  const binaries = yield* MemoryBinaryResolver;
  const installation = yield* MemoryInstallation;
  const runner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const environment = yield* HostProcess.Environment;
  const initialized = yield* PubSub.unbounded<void>();
  const lastError = yield* SubscriptionRef.make<MemoryEnvironmentStatus["lastError"]>(null);
  // A binary replaced in place gets a new mtime, so its version is read again. A failed probe is
  // kept too, so a broken binary is not spawned on every status refresh.
  const versions = new Map<
    string,
    {
      readonly mtimeMs: number;
      readonly version: string | null;
      readonly failure: MemoryCliProcessError | null;
    }
  >();

  const parseJson = (stdout: string) =>
    decodeJson(stdout).pipe(
      // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error that carries only a reason code clients match on
      Effect.mapError(() => new MemoryCliProcessError({ reason: "invalidOutput" })),
    );

  const exec = Effect.fn("MemoryService.exec")(function* (input: {
    readonly binary: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd?: string;
    readonly key?: string;
  }) {
    const output = yield* runner
      .run({
        command: input.binary,
        args: input.args,
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        // Only iglo.code's own key reaches the CLI; an ambient one would bill an account nobody chose.
        env: { ...environment, OPENROUTER_API_KEY: input.key },
        timeout: MEMORY_CLI_TIMEOUT,
        maxOutputBytes: MEMORY_CLI_MAX_STDOUT_BYTES,
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new MemoryCliProcessError({
              reason:
                error._tag === "ProcessTimeoutError"
                  ? "timeout"
                  : error._tag === "ProcessOutputLimitError"
                    ? "outputLimit"
                    : error._tag === "ProcessSpawnError"
                      ? "spawn"
                      : "invalidOutput",
            }),
        ),
      );
    const json = yield* parseJson(output.stdout);
    const cliError = decodeCliError(json);
    if (Option.isSome(cliError)) return yield* new MemoryCliError(cliError.value.error);
    if (output.code !== 0) return yield* new MemoryCliProcessError({ reason: "invalidOutput" });
    return json;
  });

  const readVersion = Effect.fn("MemoryService.readVersion")(function* (binary: string) {
    const mtimeMs = yield* fileSystem.stat(binary).pipe(
      Effect.map((info) =>
        Option.match(info.mtime, { onNone: () => 0, onSome: (mtime) => mtime.getTime() }),
      ),
      Effect.orElseSucceed(() => -1),
    );
    const cached = versions.get(binary);
    const entry =
      cached !== undefined && cached.mtimeMs === mtimeMs
        ? cached
        : yield* exec({ binary, args: ["--version"] }).pipe(
            Effect.map((json) => ({
              version: Option.getOrNull(
                Option.map(decodeVersion(json), (output) => output.version),
              ),
              failure: null,
            })),
            Effect.catch((error) =>
              // An old or foreign binary prints something else or exits non-zero: not a version we know.
              Effect.succeed(
                error._tag === "MemoryCliError" || error.reason === "invalidOutput"
                  ? { version: null, failure: null }
                  : { version: null, failure: error },
              ),
            ),
            Effect.tap((probed) => Effect.sync(() => versions.set(binary, { mtimeMs, ...probed }))),
          );
    if (entry.failure !== null) return yield* entry.failure;
    return entry.version;
  });

  const requireCompatible = Effect.fn("MemoryService.requireCompatible")(function* (
    binary: ResolvedMemoryBinary,
  ) {
    const version = yield* readVersion(binary.path);
    if (
      version === null ||
      parseSemver(version) === null ||
      compareSemverVersions(version, MEMORY_CLI_MINIMUM_VERSION) < 0
    ) {
      return yield* new MemoryCliIncompatible({
        reason: "version",
        version,
        minimumVersion: MEMORY_CLI_MINIMUM_VERSION,
      });
    }
    return version;
  });

  const resolveKey = Effect.fn("MemoryService.resolveKey")(function* (settings: ServerSettings) {
    const source = keySourceOf(settings);
    if (source === "none") return undefined;
    const value =
      source === "cloudSpeech"
        ? settings.cloudSpeechCredentials.openrouter
        : settings.memory.openrouterApiKey;
    // A vault that locked since the last run must not keep authorizing calls.
    if (isSecretReference(value)) yield* resolver.invalidate([value]);
    return yield* requireSettingsSecret(resolver, value).pipe(
      // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error that carries only a reason code clients match on
      Effect.mapError(() => new MemoryKeyUnavailable({ keySource: source })),
    );
  });

  const recordOutcome = <A, E extends MemoryCliFailure, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tap(() => SubscriptionRef.set(lastError, null)),
      Effect.tapError((error) =>
        // A bad argument or an unknown passage is the caller's; only environment-wide failures show in Settings.
        error._tag === "MemoryCliError" && !ENVIRONMENT_CLI_CODES.has(error.code)
          ? Effect.void
          : SubscriptionRef.set(lastError, {
              code: error._tag === "MemoryCliError" ? error.code : error._tag,
              message: error.message,
            }),
      ),
    );

  /** Runs a project command and returns its output once it proves to be response version 3. */
  const runCli = <A>(
    settings: ServerSettings,
    cwd: string,
    args: ReadonlyArray<string>,
    schema: Schema.ConstraintDecoder<A>,
    options: { readonly withKey: boolean } = { withKey: true },
  ) =>
    recordOutcome(
      Effect.gen(function* () {
        const binary = yield* binaries.resolve(settings.memory);
        const version = yield* requireCompatible(binary);
        const key = options.withKey ? yield* resolveKey(settings) : undefined;
        const json = yield* exec({
          binary: binary.path,
          args,
          cwd,
          ...(key === undefined ? {} : { key }),
        });
        const envelope = decodeResponseVersion(json);
        if (
          Option.isNone(envelope) ||
          envelope.value.responseVersion !== MEMORY_CLI_RESPONSE_VERSION
        ) {
          return yield* new MemoryCliIncompatible({
            reason: "responseVersion",
            version,
            minimumVersion: MEMORY_CLI_MINIMUM_VERSION,
          });
        }
        return yield* Schema.decodeUnknownEffect(schema)(json).pipe(
          // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error that carries only a reason code clients match on
          Effect.mapError(() => new MemoryCliProcessError({ reason: "invalidOutput" })),
        );
      }).pipe(Effect.scoped),
    ).pipe(Effect.withSpan("MemoryService.runCli", { attributes: { command: args[0] } }));

  const workspaceOf = Effect.fn("MemoryService.workspaceOf")(function* (target: MemoryTarget) {
    if ("threadId" in target) {
      const notFound = new MemoryWorkspaceNotFound({ kind: "thread", id: target.threadId });
      const thread = yield* threads.getThreadShell(target.threadId).pipe(Effect.orDie);
      if (thread === null) return yield* notFound;
      const project = yield* projects.getById(thread.projectId).pipe(Effect.orDie);
      if (Option.isNone(project)) return yield* notFound;
      return {
        projectId: thread.projectId,
        cwd: thread.worktreePath ?? project.value.workspaceRoot,
      };
    }
    const project = yield* projects.getById(target.projectId).pipe(Effect.orDie);
    if (Option.isNone(project)) {
      return yield* new MemoryWorkspaceNotFound({ kind: "project", id: target.projectId });
    }
    return { projectId: target.projectId, cwd: project.value.workspaceRoot };
  });

  const hasConfig = Effect.fn("MemoryService.hasConfig")(function* (cwd: string) {
    const root = yield* memoryRootOf(cwd).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    return yield* fileSystem
      .exists(path.join(root, MEMORY_CONFIG_PATH))
      .pipe(Effect.orElseSucceed(() => false));
  });

  /** Resolves the target and checks every gate again: a cached tool listing may be stale. */
  const enabledWorkspace = Effect.fn("MemoryService.enabledWorkspace")(function* (
    target: MemoryTarget,
  ) {
    const settings = yield* settingsService.getSettings;
    const workspace = yield* workspaceOf(target);
    const reason = yield* memoryDisabledReason(settings, workspace).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (reason !== null) return yield* new MemoryNotEnabled({ reason });
    return { settings, cwd: workspace.cwd };
  });

  const getStatus = Effect.gen(function* () {
    const settings = yield* settingsService.getSettings;
    const { binary, version } = yield* Effect.gen(function* () {
      const binary = yield* binaries.resolve(settings.memory).pipe(Effect.option);
      const version = Option.isNone(binary)
        ? Option.none<string | null>()
        : yield* readVersion(binary.value.path).pipe(Effect.option);
      return { binary, version };
    }).pipe(Effect.scoped);
    const known = Option.getOrNull(version);
    return {
      enabled: settings.memory.enabled,
      binary: {
        source: Option.isSome(binary) ? binary.value.source : "none",
        path: Option.isSome(binary) ? binary.value.path : null,
        version: known,
        compatible:
          known !== null &&
          parseSemver(known) !== null &&
          compareSemverVersions(known, MEMORY_CLI_MINIMUM_VERSION) >= 0,
      },
      keySource: keySourceOf(settings),
      lastError: yield* SubscriptionRef.get(lastError),
      install: { managed: settings.memory.managedInstall, ...(yield* installation.status) },
    } satisfies MemoryEnvironmentStatus;
  }).pipe(Effect.withSpan("MemoryService.getStatus"));

  return MemoryService.of({
    getStatus,
    changes: Stream.merge(
      settingsService.streamChanges.pipe(Stream.as(undefined)),
      Stream.fromPubSub(initialized),
    ),
    streamStatus: Stream.mergeAll(
      [
        // Status reads only these settings, and reading it can spawn the CLI.
        settingsService.streamChanges.pipe(
          Stream.map((settings) =>
            JSON.stringify([
              settings.memory,
              settings.memory.keySource === "cloudSpeech"
                ? settings.cloudSpeechCredentials.openrouter
                : null,
            ]),
          ),
          Stream.changes,
          Stream.map(() => undefined),
        ),
        Stream.map(SubscriptionRef.changes(lastError), () => undefined),
        Stream.map(installation.changes, () => undefined),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Stream.mapEffect(() => getStatus),
      Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
    ),
    isEnabled: Effect.fn("MemoryService.isEnabled")(function* (target) {
      return yield* enabledWorkspace(target).pipe(
        Effect.as(true),
        // A tool listing asks this; a failed lookup, defects included, must hide the tools, not break the listing.
        Effect.catchCause((cause) =>
          Effect.logWarning("memory availability check failed", cause).pipe(Effect.as(false)),
        ),
      );
    }),
    search: Effect.fn("MemoryService.search")(function* (target, input) {
      const { settings, cwd } = yield* enabledWorkspace(target);
      return yield* runCli(
        settings,
        cwd,
        [
          "search",
          ...(input.path === undefined ? [] : ["--path", input.path]),
          ...(input.limit === undefined ? [] : ["-n", String(input.limit)]),
          "--",
          input.query,
        ],
        MemorySearchOutput,
      );
    }),
    get: Effect.fn("MemoryService.get")(function* (target, passageIds) {
      const { settings, cwd } = yield* enabledWorkspace(target);
      return yield* runCli(settings, cwd, ["get", ...passageIds], MemoryGetOutput, {
        withKey: false,
      });
    }),
    status: Effect.fn("MemoryService.status")(function* (target) {
      const { settings, cwd } = yield* enabledWorkspace(target);
      // Status makes no network call, so a locked vault must not fail it.
      return yield* runCli(settings, cwd, ["status"], MemoryStatusOutput, { withKey: false });
    }),
    prepare: Effect.fn("MemoryService.prepare")(function* (target) {
      const { settings, cwd } = yield* enabledWorkspace(target);
      return yield* runCli(settings, cwd, ["prepare"], MemoryPrepareOutput);
    }),
    projectStatus: Effect.fn("MemoryService.projectStatus")(function* (projectId) {
      const { cwd } = yield* workspaceOf({ projectId });
      return { initialized: yield* hasConfig(cwd) };
    }),
    initProject: Effect.fn("MemoryService.initProject")(function* (projectId) {
      const settings = yield* settingsService.getSettings;
      const { cwd } = yield* workspaceOf({ projectId });
      const { project } = yield* runCli(settings, cwd, ["init", "--no-credentials"], InitOutput, {
        withKey: false,
      });
      // Reported relative to the repository root, where the CLI writes them, not to a subfolder project.
      const root = yield* memoryRootOf(cwd).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      const files = yield* Effect.filter(INIT_TRACKED_FILES, (file) =>
        fileSystem.exists(path.join(root, file)).pipe(Effect.orElseSucceed(() => false)),
      );
      yield* PubSub.publish(initialized, undefined);
      return { project, files };
    }),
  });
});

export const layer = Layer.effect(MemoryService, make);
