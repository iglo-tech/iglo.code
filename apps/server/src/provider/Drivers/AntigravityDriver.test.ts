import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderUsageAccess,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { AntigravitySettings } from "@t3tools/contracts/settings";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { collectLimitNotices } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpClient from "effect/http/HttpClient";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import {
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  resolveAntigravityInstanceDirectories,
} from "../antigravityAuthSupport.ts";
import { writeProviderStatusCache } from "../providerStatusCache.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import * as ModelManifest from "../ModelManifest.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { knownProviderFailureMessage } from "@t3tools/provider-core/server/failure";
import { resolveProviderCompatibility } from "../providerCompatibility.ts";
import { AntigravityDriver } from "./AntigravityDriver.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import { makeProviderInstanceRegistry } from "../ProviderInstanceRegistry.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const windowsHost = hostPlatform === "win32";
const decodeRequest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.optional(Schema.String),
      params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);
const blockedCredentialKeys = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
]);

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

const makeTestInstallation = (
  managedDirectory: string,
  overrides: Partial<AntigravityInstallation.AntigravityInstallation["Service"]> = {},
): AntigravityInstallation.AntigravityInstallation["Service"] =>
  AntigravityInstallation.AntigravityInstallation.of({
    managedDirectory,
    resolve: () => Effect.die("unused"),
    acquire: () => Effect.die("unused"),
    compatibility: (version) =>
      Effect.succeed(
        resolveProviderCompatibility(
          ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
          ProviderDriverKind.make("antigravity"),
          version,
        ),
      ),
    latestVersion: Effect.succeed(null),
    latestVersionChanges: Stream.make(null),
    checkForUpdate: Effect.void,
    fetchChannelVersion: Effect.succeed(null),
    invalidateUpdateCheck: Effect.void,
    ...overrides,
  });

const makeHarness = Effect.fn("makeAntigravityDriverHarness")(function* (
  options: {
    readonly config?: Partial<AntigravitySettings>;
    /** Extra instance variables, such as ones a parent T3 turn already exported. */
    readonly environment?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    /** Provider status saved by an earlier server run. */
    readonly statusCache?: (instanceId: ProviderInstanceId) => ServerProvider;
    readonly savedRuntimeModes?: {
      readonly current?: string;
      readonly legacy?: string;
    };
    readonly legacyUsageCopy?: boolean;
    readonly customRuntime?: boolean;
    /** Google's latest agy version, as the manifest reports it. */
    readonly latestVersion?: string | null;
    /** Replaces the chat default that the bundled manifest names. */
    readonly defaultChatModel?: string;
    /** Whether the user allows usage reads. Absent allows them, as an unanswered instance is read. */
    readonly usageAccess?: Effect.Effect<boolean>;
    /** Creates the instance through the registry with this saved answer. */
    readonly savedUsageAccess?: ProviderUsageAccess;
    /** Write a Google token so `agy usage` would run if the driver probed. */
    readonly signedIn?: boolean;
    /** Version reported by the acquired executable for usage-probe tests. */
    readonly usageVersion?: string;
    /** stdout for `agy usage --json`; omitted, the stub rejects the subcommand. */
    readonly usageStdout?: string;
    /** Creates the default instance, which runs in this home's own `~/.gemini`. */
    readonly deviceHome?: string;
    readonly noSecretService?: boolean;
  } = {},
) {
  const { usageStdout } = options;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const nodePath = yield* HostProcess.ExecutablePath;
  const bundledCatalog = yield* ModelCatalog.ModelCatalog;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-driver-" });
  // Never the checkout: the mock agent's runtime caches under HOME (Bun: `Library/Caches`, `.bun`).
  const home = path.join(root, "home");
  yield* fs.makeDirectory(home);
  const baseEnv: NodeJS.ProcessEnv = {
    ...(yield* HostProcess.Environment),
    HOME: home,
    USERPROFILE: home,
  };
  const instanceId = ProviderInstanceId.make(
    options.deviceHome === undefined ? path.basename(root) : "antigravity",
  );
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  const requestLog = path.join(root, "requests.jsonl");
  const directories = yield* resolveAntigravityInstanceDirectories(
    config.stateDir,
    instanceId,
    home,
  );
  const profileDirectory = directories.privateProfile;
  if (options.savedRuntimeModes) {
    yield* fs.makeDirectory(profileDirectory, { recursive: true });
    for (const [file, contents] of [
      ["iglo-code-runtime-modes.json", options.savedRuntimeModes.current],
      ["t3-runtime-modes.json", options.savedRuntimeModes.legacy],
    ] as const) {
      if (contents !== undefined) {
        yield* fs.writeFileString(path.join(profileDirectory, file), contents);
      }
    }
  }
  if (options.legacyUsageCopy) {
    const legacyTokenPath = path.join(
      profileDirectory,
      "usage-home",
      ".gemini",
      "antigravity-cli",
      "antigravity-oauth-token",
    );
    yield* fs.makeDirectory(path.dirname(legacyTokenPath), { recursive: true });
    yield* fs.writeFileString(legacyTokenPath, "copied legacy token");
  }
  // Ends with the vendor CLI folder, so the driver appends nothing whatever the host PATH holds.
  const vendorHome = baseEnv.HOME?.trim() || (yield* HostProcess.HomeDirectory);
  const instancePath = [
    path.join(root, "instance-bin"),
    baseEnv.PATH ?? "",
    ...[".local/bin", ".opencode/bin", ".pi/agent/bin"].map((dir) => `${vendorHome}/${dir}`),
  ].join(":");

  if (options.deviceHome) {
    const bin = path.join(root, "instance-bin");
    yield* fs.makeDirectory(bin, { recursive: true });
    const busctl = path.join(bin, "busctl");
    yield* fs.writeFileString(
      busctl,
      [
        "#!/bin/sh",
        '[ -n "$DBUS_SESSION_BUS_ADDRESS$XDG_RUNTIME_DIR" ] || exit 1',
        "echo 'org.freedesktop.DBus 123 systemd'",
        ...(options.noSecretService ? [] : ["echo 'org.freedesktop.secrets - - - (activatable)'"]),
      ].join("\n"),
    );
    yield* fs.chmod(busctl, 0o755);
  }
  const agentExecutables = new Set<string>();
  const makeExecutable = Effect.fn("AntigravityDriverTest.makeExecutable")(function* (
    name: string,
    options: {
      readonly loginRequired?: boolean;
      /** `data` of the agent's "Internal error" response to `session/new`. */
      readonly newSessionErrorData?: unknown;
      readonly initialMode?: string;
      readonly agentVersion?: string;
    } = {},
  ) {
    const directory = path.join(root, name);
    const executablePath = path.join(directory, "agy");
    yield* fs.makeDirectory(directory, { recursive: true });
    const authorizationUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2F&state=fixture-state";
    const usageOutput =
      usageStdout ??
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini",
                buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 1 }],
              },
            ],
          },
        },
      });
    yield* fs.writeFileString(
      executablePath,
      [
        "#!/bin/sh",
        `if [ "$1 $2" = "login --status" ]; then echo "Signed in as Me@example.com (Google OAuth)."; exit 0; fi`,
        `if [ "$1 $2" = "usage --json" ]; then printf '%s' ${shellQuote(usageOutput)}; exit 0; fi`,
        ...(options.loginRequired
          ? [`printf '%s\\n' ${shellQuote(ANTIGRAVITY_AUTH_STDOUT_PREFIX + authorizationUrl)}`]
          : []),
        ...(options.newSessionErrorData === undefined
          ? []
          : [
              `export T3_ACP_NEW_SESSION_ERROR_DATA=${shellQuote(JSON.stringify(options.newSessionErrorData))}`,
            ]),
        ...(options.initialMode === undefined
          ? []
          : [`export T3_ACP_INITIAL_MODE=${shellQuote(options.initialMode)}`]),
        `export T3_ACP_AGENT_VERSION=${shellQuote(options.agentVersion ?? "1.5.12")}`,
        `exec ${shellQuote(nodePath)} ${shellQuote(mockAgentPath)} "$@"`,
        "",
      ].join("\n"),
    );
    yield* fs.chmod(executablePath, 0o755);
    agentExecutables.add(executablePath);
    return {
      executablePath,
      source: "managed",
      version: name,
      managedVersionDirectory: directory,
    } satisfies AntigravityInstallation.AntigravityExecutable;
  });

  const first = yield* makeExecutable("runtime 'one");
  const second = yield* makeExecutable("runtime two");
  const signedOut = yield* makeExecutable("runtime signed-out", { loginRequired: true });
  const controls: {
    selected: AntigravityInstallation.AntigravityExecutable;
    failResolution: boolean;
    spawnErrorCode: string | undefined;
  } = {
    selected: options.customRuntime ? { ...first, source: "override", version: null } : first,
    failResolution: false,
    spawnErrorCode: undefined,
  };
  if (options.usageVersion !== undefined) {
    controls.selected = { ...controls.selected, version: options.usageVersion };
  }
  const acquisitions: Array<{ binaryPath: string | undefined; path: string | undefined }> = [];
  const releases: Array<string | null> = [];
  const releaseCount = yield* SubscriptionRef.make(0);
  const launches: Array<{
    command: string;
    args: ReadonlyArray<string>;
    cwd: string | undefined;
    extendEnv: boolean | undefined;
    environment: Record<string, string | undefined>;
    profileDirectory: string | undefined;
    forceFileStorage: string | undefined;
    credentialKeys: ReadonlyArray<string>;
    agent: boolean;
    /** Files below --gemini-dir at launch. */
    profileEntries: ReadonlyArray<string>;
    handle: ChildProcessSpawner.ChildProcessHandle;
  }> = [];

  const manifestVersion = yield* SubscriptionRef.make<string | null>(options.latestVersion ?? null);
  const updateChecked = yield* Deferred.make<void>();
  let updateCheckInvalidations = 0;
  const installation = makeTestInstallation(root, {
    latestVersion: SubscriptionRef.get(manifestVersion),
    latestVersionChanges: SubscriptionRef.changes(manifestVersion),
    checkForUpdate: Deferred.succeed(updateChecked, undefined).pipe(Effect.asVoid),
    fetchChannelVersion: SubscriptionRef.get(manifestVersion),
    invalidateUpdateCheck: Effect.sync(() => {
      updateCheckInvalidations += 1;
    }),
    resolve: () =>
      Effect.gen(function* () {
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        return controls.selected;
      }),
    acquire: (binaryPath, environment) =>
      Effect.gen(function* () {
        acquisitions.push({ binaryPath, path: environment?.PATH });
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        const selected = controls.selected;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            releases.push(selected.version);
          }).pipe(Effect.andThen(SubscriptionRef.update(releaseCount, (count) => count + 1))),
        );
        return selected;
      }),
  });
  const observedSpawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand")
        return yield* Effect.die("Unexpected process pipeline.");
      if (controls.spawnErrorCode !== undefined) {
        return yield* PlatformError.systemError({
          _tag: "Unknown",
          module: "ChildProcess",
          method: "spawn",
          cause: Object.assign(new Error(`spawn node ${controls.spawnErrorCode}`), {
            code: controls.spawnErrorCode,
          }),
        });
      }
      const profileFlag = command.args.indexOf("--gemini-dir");
      const profileEntries =
        profileFlag < 0
          ? []
          : yield* fs.readDirectory(String(command.args[profileFlag + 1]), { recursive: true });
      const handle = yield* spawner.spawn(command);
      const environment = command.options.env ?? {};
      const env = (name: string) => {
        const value = environment[name];
        return Redacted.isRedacted(value) ? Redacted.value(value) : value;
      };
      const args = command.args.map(String);
      launches.push({
        command: command.command,
        args,
        cwd: command.options.cwd,
        extendEnv: command.options.extendEnv,
        environment: Object.fromEntries(Object.keys(environment).map((name) => [name, env(name)])),
        profileDirectory: env("GEMINI_HOME"),
        forceFileStorage: env("AGY_ACP_FORCE_FILE_STORAGE"),
        credentialKeys: Object.keys(environment).filter((key) =>
          blockedCredentialKeys.has(key.toUpperCase()),
        ),
        agent: agentExecutables.has(command.command) && args[0] === "acp",
        profileEntries,
        handle,
      });
      return handle;
    }),
  );
  if (options.statusCache) {
    yield* writeProviderStatusCache({
      filePath: path.join(config.providerStatusCacheDir, `${instanceId}.json`),
      provider: options.statusCache(instanceId),
    });
  }
  if (options.signedIn) {
    const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
    yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
    yield* fs.writeFileString(tokenPath, "fixture-token");
  }
  const createInput = {
    instanceId,
    displayName: "Google test account",
    enabled: true,
    config: { ...AntigravityDriver.defaultConfig(), ...options.config },
    environment: [
      { name: "PATH", value: instancePath },
      { name: "HOME", value: options.deviceHome ?? home },
      { name: "USERPROFILE", value: home },
      { name: "T3_ACP_ANTIGRAVITY", value: "1" },
      { name: "T3_ACP_REQUEST_LOG_PATH", value: requestLog },
      { name: "GEMINI_API_KEY", value: "must-not-be-used" },
      { name: "google_api_key", value: "must-not-be-used" },
      { name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/must-not-be-used.json" },
      { name: "GOOGLE_GENAI_USE_VERTEXAI", value: "true" },
      { name: "GEMINI_HOME", value: "/must-not-be-used" },
      { name: "BROWSER", value: "must-not-run" },
      ...(options.environment ?? []),
    ].map((variable) => ({ ...variable, sensitive: false })),
  };
  const { savedUsageAccess } = options;
  const create =
    savedUsageAccess === undefined
      ? AntigravityDriver.create({
          ...createInput,
          // iglo.code reads usage unless the user denied it, as the registry passes it.
          usageAccess: options.usageAccess ?? Effect.succeed(true),
        })
      : Effect.gen(function* () {
          const { instanceId: _instanceId, ...entry } = createInput;
          const { registry } = yield* makeProviderInstanceRegistry({
            drivers: [AntigravityDriver],
            configMap: {
              [instanceId]: {
                ...entry,
                driver: AntigravityDriver.driverKind,
                config: { ...entry.config, enabled: true },
                usageAccess: savedUsageAccess,
              },
            },
          });
          const created = yield* registry.getInstance(instanceId);
          return created ?? (yield* Effect.die("The registry did not create Antigravity."));
        });
  const instance = yield* create.pipe(
    Effect.provideService(AntigravityInstallation.AntigravityInstallation, installation),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, baseEnv),
    Effect.provideService(
      ModelCatalog.ModelCatalog,
      options.defaultChatModel === undefined
        ? bundledCatalog
        : ModelCatalog.ModelCatalog.of({
            ...bundledCatalog,
            current: () =>
              Effect.succeed({ models: [], defaultChatModel: options.defaultChatModel }),
          }),
    ),
  );
  const refresh = instance.refreshModels;
  if (!refresh) return yield* Effect.die("Antigravity does not expose model refresh.");
  const readRequests = Effect.gen(function* () {
    if (!(yield* fs.exists(requestLog))) return [];
    const text = yield* fs.readFileString(requestLog);
    return yield* Effect.forEach(text.split(/\r?\n/u).filter(Boolean), (line) =>
      decodeRequest(line),
    );
  });
  const assertClosed = Effect.gen(function* () {
    for (const launch of launches) {
      yield* launch.handle.exitCode.pipe(Effect.ignore);
      expect(yield* launch.handle.isRunning).toBe(false);
      if (launch.cwd && launch.args[0] !== "usage") {
        expect(yield* fs.exists(launch.cwd)).toBe(false);
      }
    }
  });
  return {
    instance,
    refresh,
    makeExecutable,
    fs,
    path,
    profileDirectory,
    instancePath,
    first,
    second,
    signedOut,
    controls,
    manifestVersion,
    updateChecked,
    updateCheckInvalidations: () => updateCheckInvalidations,
    acquisitions,
    releases,
    // The background usage read releases its lease after the refresh that started it returns.
    awaitReleases: (count: number) =>
      SubscriptionRef.changes(releaseCount).pipe(
        Stream.filter((released) => released >= count),
        Stream.take(1),
        Stream.runDrain,
      ),
    launches,
    readRequests,
    assertClosed,
  };
});

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-antigravity-driver-config-",
}).pipe(
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Unexpected quota request")),
    ),
  ),
  Layer.provideMerge(
    BackgroundPolicy.layer.pipe(
      Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) })),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(layerDeps),
);

it.layer(layerTest)("AntigravityDriver", (it) => {
  it.effect("removes a copied quota token from older versions", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ legacyUsageCopy: true });
      expect(yield* h.fs.exists(h.path.join(h.profileDirectory, "usage-home"))).toBe(false);
    }),
  );

  it.effect("starts a PATH agy from the version and commands in the saved provider status", () =>
    Effect.gen(function* () {
      const saved = (instanceId: ProviderInstanceId, type = "oauth-personal") =>
        ({
          instanceId,
          driver: ProviderDriverKind.make("antigravity"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated", type },
          checkedAt: "2026-11-30T00:00:00.000Z",
          version: "1.5.20",
          models: [],
          slashCommands: [{ name: "compact" }],
          skills: [],
        }) satisfies ServerProvider;

      const h = yield* makeHarness({ statusCache: saved, customRuntime: true });
      expect(yield* h.instance.snapshot.refresh).toMatchObject({
        installed: true,
        version: "1.5.20",
        slashCommands: [{ name: "compact" }],
      });
      expect(h.launches.filter((launch) => launch.agent)).toEqual([]);

      const otherSignIn = yield* makeHarness({
        statusCache: (instanceId) => saved(instanceId, "gemini-api-key"),
        customRuntime: true,
      });
      expect(yield* otherSignIn.instance.snapshot.refresh).toMatchObject({
        version: null,
        slashCommands: [],
      });
    }),
  );

  it.effect("prefers valid iglo.code runtime modes over legacy modes", () =>
    Effect.gen(function* () {
      const modes = ["approval-required", "auto-accept-edits", "auto", "full-access"];
      const legacy = JSON.stringify({ authMethod: "oauth-personal", modes });
      const currentModes = ["approval-required", "auto-accept-edits", "full-access"];
      const current = JSON.stringify({ authMethod: "oauth-personal", modes: currentModes });
      const fromLegacy = yield* makeHarness({ savedRuntimeModes: { legacy } });
      expect((yield* fromLegacy.instance.snapshot.getSnapshot).supportedRuntimeModes).toEqual(
        modes,
      );

      const currentWins = yield* makeHarness({ savedRuntimeModes: { current, legacy } });
      expect((yield* currentWins.instance.snapshot.getSnapshot).supportedRuntimeModes).toEqual(
        currentModes,
      );
    }),
  );

  it.effect.skipIf(windowsHost)(
    "refreshes the selected executable and limits form capabilities to chat",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.status).toBe("ready");
        expect(snapshot.auth.status).toBe("authenticated");
        expect(snapshot.models.map((model) => model.slug)).toEqual([
          "gemini-test-low",
          "gemini-test-high",
        ]);
        expect(snapshot.models[0]?.aliases).toContain(ANTIGRAVITY_DEFAULT_MODEL);
        expect(snapshot.models.every((model) => model.isLegacy !== true)).toBe(true);
        expect(snapshot.slashCommands.map((command) => command.name)).toEqual(["plan", "logout"]);
        expect(snapshot.supportsTextGeneration).toBe(true);
        h.controls.selected = h.second;
        yield* h.refresh();

        expect(h.acquisitions).toEqual([
          { binaryPath: "", path: h.instancePath },
          { binaryPath: "", path: h.instancePath },
          { binaryPath: "", path: h.instancePath },
        ]);
        const agentLaunches = h.launches.filter((launch) => launch.agent);
        expect(agentLaunches.map((launch) => launch.command)).toEqual([
          h.first.executablePath,
          h.second.executablePath,
        ]);
        for (const launch of agentLaunches) {
          expect(launch.args).toEqual([
            "acp",
            "--gemini-dir",
            h.profileDirectory,
            "--app-data-dir",
            "antigravity-acp",
          ]);
          expect(launch.profileDirectory).toBe(h.profileDirectory);
          expect(launch.forceFileStorage).toBe("1");
          expect(launch.extendEnv).toBe(false);
        }
        for (const launch of h.launches) expect(launch.credentialKeys).toEqual([]);
        expect(h.releases).toEqual([h.first.version, h.first.version, h.second.version]);
        const requests = yield* h.readRequests;
        const refreshMethods = [
          "initialize",
          "auth/login",
          "session/new",
          "session/set_config_option",
          "session/set_config_option",
        ];
        expect(requests.map((request) => request.method)).toEqual([
          ...refreshMethods,
          ...refreshMethods,
        ]);
        // Each refresh reads the other model's levels, then restores the model it started on.
        expect(
          requests
            .filter((request) => request.method === "session/set_config_option")
            .map((request) => [request.params?.configId, request.params?.value]),
        ).toEqual([
          ["model", "gemini-test-high"],
          ["model", "gemini-test-low"],
          ["model", "gemini-test-high"],
          ["model", "gemini-test-low"],
        ]);
        expect(
          requests
            .filter((request) => request.method === "auth/login")
            .map((request) => request.params?.methodId),
        ).toEqual(["oauth-personal", "oauth-personal"]);
        expect(
          requests
            .filter((request) => request.method === "session/new")
            .map((request) => request.params?.mcpServers),
        ).toEqual([[], []]);
        yield* h.assertClosed;
        yield* h.instance.textGeneration
          .generateThreadTitle({
            cwd: h.profileDirectory,
            message: "Name this thread",
            modelSelection: { instanceId: h.instance.instanceId, model: "gemini-test-low" },
          })
          .pipe(Effect.ignore);
        const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-chat-" });
        const threadId = ThreadId.make("thread-antigravity-capabilities");
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: workspace,
        });
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        const session = yield* h.instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-capabilities"),
          modelSelection,
          runtimePolicy,
        });
        yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });

        const helper = {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          session: { notices: {}, compaction: {} },
        };
        expect(
          (yield* h.readRequests)
            .filter((request) => request.method === "initialize")
            .map((request) => request.params?.clientCapabilities),
        ).toEqual([
          // Two model refreshes, then thread title generation.
          helper,
          helper,
          helper,
          {
            fs: { readTextFile: true, writeTextFile: false },
            terminal: false,
            session: { notices: {}, compaction: {} },
            elicitation: { form: {} },
          },
        ]);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "references linked global skills without widening permissions in any runtime mode",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const userHome = yield* fs.makeTempDirectoryScoped();
        const skillSource = path.join(userHome, "dotfiles", "skills", "review");
        const configSkills = path.join(userHome, ".gemini", "config", "skills");
        yield* fs.makeDirectory(skillSource, { recursive: true });
        yield* fs.writeFileString(path.join(skillSource, "SKILL.md"), "---\nname: review\n---\n");
        yield* fs.makeDirectory(configSkills, { recursive: true });
        yield* fs.symlink(skillSource, path.join(configSkills, "review"));
        const h = yield* makeHarness({ environment: [{ name: "HOME", value: userHome }] });
        const workspace = yield* fs.makeTempDirectoryScoped();
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
        // The agy CLI rejects `yolo` and `auto_edit`; it stays in `default` and T3 answers its requests.
        h.controls.selected = yield* h.makeExecutable("runtime cli", { initialMode: "auto_edit" });
        for (const runtimeMode of [
          "full-access",
          "auto-accept-edits",
          "auto",
          "approval-required",
        ] as const) {
          const requestsBefore = (yield* h.readRequests).length;
          const cliThreadId = ThreadId.make(`thread-antigravity-cli-${runtimeMode}`);
          const cliPolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode,
            interactionMode: "default",
            cwd: workspace,
          });
          const cliSession = yield* h.instance.orchestrationAdapter.openSession({
            threadId: cliThreadId,
            providerSessionId: ProviderSessionId.make(`provider-session-cli-${runtimeMode}`),
            modelSelection,
            runtimePolicy: cliPolicy,
          });
          yield* cliSession.ensureThread({
            threadId: cliThreadId,
            modelSelection,
            runtimePolicy: cliPolicy,
          });
          // agy denies skill reads through profile config links that point outside --gemini-dir.
          expect(
            yield* decodeJson(
              yield* fs.readFileString(path.join(h.profileDirectory, "config", "skills.json")),
            ),
          ).toEqual({
            entries: [{ path: configSkills }],
          });
          expect(
            yield* decodeJson(
              yield* fs.readFileString(
                path.join(h.profileDirectory, "antigravity-acp", "settings.json"),
              ),
            ),
          ).not.toHaveProperty("permissions");
          expect(h.launches.at(-1)?.args).toEqual([
            "acp",
            "--gemini-dir",
            h.profileDirectory,
            "--app-data-dir",
            "antigravity-acp",
            "--log-file",
            expect.stringMatching(/[/\\]antigravity-acp[/\\]log[/\\]acp-server-t3-[^/\\]+\.log$/),
          ]);
          expect(
            (yield* h.readRequests)
              .slice(requestsBefore)
              .filter(
                (request) =>
                  request.method === "session/set_config_option" &&
                  request.params?.configId === "mode",
              )
              .map((request) => request.params?.value),
          ).toEqual(["default"]);
        }
      }),
  );

  it.effect.skipIf(windowsHost)(
    "gives a thread session its own T3 thread and MCP fallback environment",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          environment: [
            { name: "IGLO_CODE_THREAD_ID", value: "thread-antigravity-ambient" },
            { name: "IGLO_CODE_ACP_MCP_ENDPOINT", value: "http://127.0.0.1:9/ambient" },
            { name: "IGLO_CODE_ACP_MCP_AUTHORIZATION", value: "Bearer ambient-token" },
            { name: "IGLO_CODE_ACP_MCP_NODE", value: "/ambient/node" },
            { name: "IGLO_CODE_ACP_MCP_ENTRYPOINT", value: "/ambient/entrypoint.mjs" },
          ],
        });
        yield* h.refresh();
        const endpoint = "http://127.0.0.1:43126/mcp";
        const threadId = ThreadId.make("thread-antigravity-process-environment");
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("environment-antigravity-process-environment"),
          threadId,
          providerSessionId: "mcp-session-antigravity-process-environment",
          providerInstanceId: h.instance.instanceId,
          endpoint,
          authorizationHeader: "Bearer antigravity-thread-token",
          browserToolsAvailable: false,
        });
        // Running from source, the fallback entrypoint is this process's script.
        const entrypoint = h.path.resolve(process.argv[1]!);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-environment-" });
            const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-process-environment",
              ),
              modelSelection,
              runtimePolicy,
            });
            yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          }),
        );

        // Gemini Enterprise can strip the native MCP servers, and the documented `acp-mcp-call`
        // fallback reads these from the shell.
        const agentLaunches = h.launches.filter((launch) => launch.agent);
        expect(agentLaunches).toHaveLength(2);
        expect(agentLaunches[1]?.environment).toMatchObject({
          IGLO_CODE_THREAD_ID: threadId,
          IGLO_CODE_ACP_MCP_ENDPOINT: endpoint,
          IGLO_CODE_ACP_MCP_AUTHORIZATION: "Bearer antigravity-thread-token",
          IGLO_CODE_ACP_MCP_NODE: process.execPath,
          IGLO_CODE_ACP_MCP_ENTRYPOINT: entrypoint,
        });
        // Model refresh and sign-in launches are not part of a thread.
        expect(agentLaunches[0]?.environment).toMatchObject({
          IGLO_CODE_THREAD_ID: "thread-antigravity-ambient",
          IGLO_CODE_ACP_MCP_ENDPOINT: "http://127.0.0.1:9/ambient",
          IGLO_CODE_ACP_MCP_AUTHORIZATION: "Bearer ambient-token",
          IGLO_CODE_ACP_MCP_NODE: "/ambient/node",
          IGLO_CODE_ACP_MCP_ENTRYPOINT: "/ambient/entrypoint.mjs",
        });
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "says system resources are unavailable when the OS refuses to launch the browser helper",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        h.controls.spawnErrorCode = "EAGAIN";
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        const error = yield* h.instance.orchestrationAdapter
          .openSession({
            threadId: ThreadId.make("thread-antigravity-no-resources"),
            providerSessionId: ProviderSessionId.make("provider-session-antigravity-no-resources"),
            modelSelection,
            runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: h.profileDirectory,
            }),
          })
          .pipe(Effect.scoped, Effect.flip);
        expect(knownProviderFailureMessage(error)).toBe(
          "Antigravity's helper process could not start because system resources are temporarily unavailable. Try again shortly.",
        );
        expect(Cause.pretty(Cause.fail(error))).toContain("spawn node EAGAIN");
      }),
  );

  // 1.5.0 offers Claude and GPT only to allowlisted editors such as Zed, so the manifest rates it broken.
  for (const agentVersion of ["1.4.5", "1.5.0"] as const) {
    it.effect.skipIf(windowsHost)(
      `refuses to open a session on a custom executable at ${agentVersion}`,
      () =>
        Effect.gen(function* () {
          const h = yield* makeHarness();
          const old = yield* h.makeExecutable("runtime old", { agentVersion });
          h.controls.selected = { ...old, source: "override", version: null };
          const threadId = ThreadId.make("thread-antigravity-old-runtime");
          const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
          const error = yield* Effect.scoped(
            Effect.gen(function* () {
              const workspace = yield* h.fs.makeTempDirectoryScoped({
                prefix: "t3-ag-old-runtime-",
              });
              const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                runtimeMode: "approval-required",
                interactionMode: "default",
                cwd: workspace,
              });
              const session = yield* h.instance.orchestrationAdapter.openSession({
                threadId,
                providerSessionId: ProviderSessionId.make(
                  "provider-session-antigravity-old-runtime",
                ),
                modelSelection,
                runtimePolicy,
              });
              yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
            }),
          ).pipe(Effect.flip);
          const message = `Antigravity ${agentVersion} does not work with this iglo.code release. Update the Antigravity executable at ${old.executablePath} to >=1.5.22 <2, then retry.`;
          expect(knownProviderFailureMessage(error)).toBe(message);
          expect((yield* h.refresh().pipe(Effect.flip)).detail).toBe(message);
          const methods = (yield* h.readRequests).map((request) => request.method);
          expect(methods).toContain("initialize");
          expect(methods).not.toContain("session/new");
          yield* h.assertClosed;
        }),
    );
  }

  it.effect.skipIf(windowsHost)(
    "says the configuration blocks Google sign-in instead of asking to retry (#69771)",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const gateway = yield* h.makeExecutable("runtime gateway");
        // Output and exit code of `agy acp --login` 1.6.6 with AGY_LLM_GATEWAY_URL set.
        yield* h.fs.writeFileString(
          gateway.executablePath,
          [
            "#!/bin/sh",
            `printf '\\n%s\\n\\n' "interactive Google sign-in isn't available in this configuration"`,
            "exit 1",
            "",
          ].join("\n"),
        );
        h.controls.selected = gateway;
        const auth = h.instance.auth;
        if (!auth) return yield* Effect.die("Antigravity does not expose sign-in.");
        yield* auth.start("owner");
        const failed = yield* auth.subscribe("owner").pipe(
          Stream.filter((state) => state.phase === "failed"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(failed.message).toMatch(/configuration/i);
        expect(failed.message).not.toContain("Start sign-in again");
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "closes refresh processes and clears account metadata when Google sign-in is required",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        h.controls.selected = h.signedOut;
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toContain("Sign in to Antigravity");
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.auth.status).toBe("unauthenticated");
        expect(snapshot.models).toEqual([]);
        expect(snapshot.slashCommands).toEqual([]);
        expect(snapshot.supportsTextGeneration).toBe(false);
        expect(h.acquisitions).toHaveLength(3);
        expect(h.releases).toEqual([h.first.version, h.first.version, h.signedOut.version]);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "runs a copy an earlier release downloaded without updating it, and offers the device install",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ latestVersion: "1.5.18" });
        h.controls.selected = yield* h.makeExecutable("1.5.17", { agentVersion: "1.5.17" });
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.setup?.canInstall).toBe(true);
        expect(snapshot.message).toContain(
          "curl -fsSL https://antigravity.google/cli/install.sh | bash",
        );
        expect(snapshot.versionAdvisory).toMatchObject({
          latestVersion: "1.5.18",
          canUpdate: false,
        });
        const maintenance = yield* h.instance.snapshot.resolveMaintenance();
        expect(maintenance.update).toBeNull();
        yield* h.instance.invalidateCaches ?? Effect.void;
        expect(h.updateCheckInvalidations()).toBe(1);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "routes outdated standalone PATH agy updates through agy update even when an older managed runtime exists",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-home-" });
        const standalonePath = path.join(fakeHome, ".local", "bin", "agy");
        yield* fs.makeDirectory(path.dirname(standalonePath), { recursive: true });
        yield* fs.writeFileString(standalonePath, "\x7fELF-fake-agy", { mode: 0o755 });
        const realStandalonePath = yield* fs.realPath(standalonePath);

        const h = yield* makeHarness({
          environment: [{ name: "HOME", value: fakeHome }],
          latestVersion: "1.5.18",
        });
        h.controls.selected = {
          executablePath: standalonePath,
          source: "path",
          version: "1.5.11",
          managedVersionDirectory: null,
        };
        yield* h.instance.snapshot.refresh;
        yield* Deferred.await(h.updateChecked);
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.version).toBe("1.5.11");
        expect(snapshot.setup?.canInstall).toBe(false);
        expect(snapshot.versionAdvisory).toMatchObject({
          status: "behind_latest",
          currentVersion: "1.5.11",
          latestVersion: "1.5.18",
          canUpdate: true,
          updateCommand: "agy update",
        });
        const maintenance = yield* h.instance.snapshot.resolveMaintenance();
        expect(maintenance.latestVersion).toBeNull();
        expect(maintenance.requireVerifiedLatestVersion).toBe(true);
        expect(yield* maintenance.lookupLatestVersion ?? Effect.succeed(null)).toBe("1.5.18");
        expect(maintenance.update).toMatchObject({
          executable: realStandalonePath,
          args: ["update"],
          command: "agy update",
        });
        // Present as undefined so the runner's extendEnv spawn removes a host value.
        expect(Object.hasOwn(maintenance.update?.env ?? {}, "AGY_CLI_DISABLE_AUTO_UPDATE")).toBe(
          true,
        );
        expect(maintenance.update?.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBeUndefined();

        // A PATH agy at the manifest version stays current.
        h.controls.selected = {
          executablePath: standalonePath,
          source: "path",
          version: "1.5.18",
          managedVersionDirectory: null,
        };
        yield* h.instance.snapshot.refresh;
        expect((yield* h.instance.snapshot.getSnapshot).versionAdvisory).toMatchObject({
          status: "current",
          latestVersion: "1.5.18",
        });
      }),
  );

  it.effect.skipIf(windowsHost)(
    "expands ~ in the user's skills.json only for a checked agy that does so",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-home-" });
        const skillDirectory = path.join(fakeHome, ".agents", "skills", "yagni");
        const configDirectory = path.join(fakeHome, ".gemini", "config");
        yield* fs.makeDirectory(skillDirectory, { recursive: true });
        yield* fs.makeDirectory(configDirectory, { recursive: true });
        yield* fs.writeFileString(path.join(skillDirectory, "SKILL.md"), "---\nname: yagni\n---\n");
        yield* fs.writeFileString(
          path.join(configDirectory, "skills.json"),
          JSON.stringify({ entries: [{ path: "~/.agents/skills" }] }),
        );
        const h = yield* makeHarness({ environment: [{ name: "HOME", value: fakeHome }] });
        const listsHomeSkill = Effect.gen(function* () {
          yield* h.instance.snapshot.refresh;
          const snapshot = yield* h.instance.snapshotForCwd!(configDirectory);
          return snapshot.skills.some((skill) => skill.name === "yagni");
        });

        h.controls.selected = { ...h.first, version: "1.5.29" };
        expect(yield* listsHomeSkill).toBe(false);
        h.controls.selected = { ...h.first, version: "1.5.30" };
        expect(yield* listsHomeSkill).toBe(true);
        // A replacement that reports no version is not the 1.5.30 the status still shows.
        h.controls.selected = { ...h.second, source: "override", version: null };
        expect(yield* listsHomeSkill).toBe(false);
        expect((yield* h.instance.snapshot.getSnapshot).version).toBe("1.5.30");
      }),
  );

  it.effect.skipIf(windowsHost)(
    "keeps package-managed, wrapped, read-only, and non-standard PATH agy installs manual-only",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-manual-home-" });
        const localBin = path.join(fakeHome, ".local", "bin");
        yield* fs.makeDirectory(localBin, { recursive: true });

        // 1. A wrapper script at ~/.local/bin/agy must stay manual-only.
        const wrapperPath = path.join(localBin, "agy");
        yield* fs.writeFileString(wrapperPath, '#!/bin/sh\nexec /opt/agy "$@"\n', { mode: 0o755 });
        const realWrapperPath = yield* fs.realPath(wrapperPath);

        // 2. A Homebrew Cellar binary symlinked from PATH must stay manual-only.
        const brewTarget = path.join(
          fakeHome,
          "opt",
          "homebrew",
          "Cellar",
          "agy",
          "1.5.11",
          "bin",
          "agy",
        );
        yield* fs.makeDirectory(path.dirname(brewTarget), { recursive: true });
        yield* fs.writeFileString(brewTarget, "\x7fELF-brew-agy", { mode: 0o755 });
        const brewLink = path.join(fakeHome, "brew-bin", "agy");
        yield* fs.makeDirectory(path.dirname(brewLink), { recursive: true });
        yield* fs.symlink(brewTarget, brewLink);
        const realBrewTarget = yield* fs.realPath(brewTarget);

        // 3. A native binary outside ~/.local/bin must stay manual-only.
        const customDirBinary = path.join(fakeHome, "custom-bin", "agy");
        yield* fs.makeDirectory(path.dirname(customDirBinary), { recursive: true });
        yield* fs.writeFileString(customDirBinary, "\x7fELF-custom-agy", { mode: 0o755 });
        const realCustomBinary = yield* fs.realPath(customDirBinary);

        const h = yield* makeHarness({
          environment: [{ name: "HOME", value: fakeHome }],
          latestVersion: "1.5.18",
        });

        for (const [candidate, expectedInstallPath] of [
          [wrapperPath, realWrapperPath],
          [brewLink, realBrewTarget],
          [customDirBinary, realCustomBinary],
        ] as const) {
          h.controls.selected = {
            executablePath: candidate,
            source: "path",
            version: "1.5.11",
            managedVersionDirectory: null,
          };
          yield* h.instance.snapshot.refresh;
          const snapshot = yield* h.instance.snapshot.getSnapshot;
          expect(snapshot.setup?.canInstall).toBe(false);
          expect(snapshot.versionAdvisory).toMatchObject({
            status: "behind_latest",
            currentVersion: "1.5.11",
            latestVersion: "1.5.18",
            canUpdate: false,
            updateCommand: null,
          });
          expect(snapshot.versionAdvisory?.message).toContain(expectedInstallPath);
          const maintenance = yield* h.instance.snapshot.resolveMaintenance();
          expect(maintenance.update).toBeNull();
          expect(maintenance.installPath).toBe(expectedInstallPath);
        }

        // 4. A read-only ~/.local/bin/agy native binary must stay manual-only.
        yield* fs.writeFileString(wrapperPath, "\x7fELF-readonly-agy", { mode: 0o555 });
        yield* fs.chmod(wrapperPath, 0o555);
        h.controls.selected = {
          executablePath: wrapperPath,
          source: "path",
          version: "1.5.11",
          managedVersionDirectory: null,
        };
        yield* h.instance.snapshot.refresh;
        expect((yield* h.instance.snapshot.getSnapshot).versionAdvisory).toMatchObject({
          status: "behind_latest",
          canUpdate: false,
          updateCommand: null,
        });
        expect((yield* h.instance.snapshot.resolveMaintenance()).update).toBeNull();
        yield* fs.chmod(wrapperPath, 0o755);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "disables install and automatic updates when a custom binaryPath is configured",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          config: { binaryPath: "/custom/agy" },
          latestVersion: "1.5.18",
        });
        yield* h.instance.snapshot.refresh;
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.setup?.canInstall).toBe(false);
        expect(snapshot.versionAdvisory?.canUpdate ?? false).toBe(false);
        const maintenance = yield* h.instance.snapshot.resolveMaintenance();
        expect(maintenance.update).toBeNull();
      }),
  );

  it.effect.skipIf(windowsHost)("keeps the previous catalog when executable resolution fails", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.refresh();
      const before = yield* h.instance.snapshot.getSnapshot;
      h.controls.failResolution = true;
      const error = yield* h.refresh().pipe(Effect.flip);
      expect(error.detail).toBe("Fixture resolution failed.");
      const after = yield* h.instance.snapshot.getSnapshot;
      expect(after.models).toEqual(before.models);
      expect(after.auth).toEqual(before.auth);
      expect(h.acquisitions).toHaveLength(3);
      yield* h.awaitReleases(2);
      expect(h.releases).toEqual([h.first.version, h.first.version]);
      yield* h.assertClosed;
    }),
  );

  it.effect.skipIf(windowsHost)(
    "never copies unrecognized agent error details into the refresh error",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const before = yield* h.instance.snapshot.getSnapshot;
        const generic =
          "Could not refresh Antigravity models. The previous model list is unchanged.";
        const secret = "https://accounts.example.test/o/oauth2?code=sk-secret-123";
        h.controls.selected = yield* h.makeExecutable("runtime socks with extra", {
          newSessionErrorData: {
            details: `Traceback (most recent call last):\n  proxy ${secret}\npython-socks is required to use a SOCKS proxy`,
          },
        });
        const known = yield* h.refresh().pipe(Effect.flip);
        expect(known.detail).toBe(
          `${generic} Antigravity reported: python-socks is required to use a SOCKS proxy`,
        );

        h.controls.selected = yield* h.makeExecutable("runtime unknown details", {
          newSessionErrorData: { details: `Token refresh failed for ${secret}` },
        });
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toBe(generic);
        const after = yield* h.instance.snapshot.getSnapshot;
        expect(after.models).toEqual(before.models);
        expect(after.auth).toEqual(before.auth);
        expect(JSON.stringify(after)).not.toContain("sk-secret-123");
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "runs the default instance in the device's own profile and resumes an earlier thread there",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const deviceHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-device-home-" });
        const geminiHome = path.join(deviceHome, ".gemini");
        const app = path.join(geminiHome, "antigravity-cli");
        yield* fs.makeDirectory(app, { recursive: true });
        yield* fs.writeFileString(path.join(app, "settings.json"), "user settings");
        const h = yield* makeHarness({
          deviceHome,
          environment: [
            { name: "SSH_CONNECTION", value: "10.0.0.1 1 10.0.0.2 22" },
            { name: "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", value: "1" },
          ],
        });
        const nativeSessionId = "3f0d6c0e-5b7a-4c55-9a0e-1c2d3e4f5a6b";
        const earlier = path.join(h.profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(earlier, { recursive: true });
        yield* fs.writeFileString(path.join(earlier, `${nativeSessionId}.db`), "earlier turns");

        const threadId = ThreadId.make("thread-antigravity-device");
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-device-cwd-" }),
        });
        const session = yield* h.instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-device"),
          modelSelection,
          runtimePolicy,
          initialNativeThreadId: nativeSessionId,
        });
        yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });

        const [launch] = h.launches.filter((candidate) => candidate.agent);
        expect(launch?.args.slice(0, 5)).toEqual([
          "acp",
          "--gemini-dir",
          geminiHome,
          "--app-data-dir",
          "antigravity-cli",
        ]);
        // Any of these would hide a sign-in plain `agy` keeps in the OS keyring.
        expect(launch?.environment.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
        if ((yield* HostProcess.Platform) === "linux") {
          expect(launch?.environment.SSH_CONNECTION).toBeUndefined();
        }
        expect(
          (yield* h.readRequests)
            .filter((request) => request.method === "session/resume")
            .map((request) => request.params?.sessionId),
        ).toEqual([nativeSessionId]);
        expect(
          yield* fs.readFileString(path.join(app, "conversations", `${nativeSessionId}.db`)),
        ).toBe("earlier turns");
        // Plain `agy` keeps its own setup.
        expect(yield* fs.readFileString(path.join(app, "settings.json"))).toBe("user settings");
        expect(yield* fs.readDirectory(geminiHome)).toEqual(["antigravity-cli"]);
      }),
  );

  it.effect.each(windowsHost ? [] : (["device", "private"] as const))(
    "writes text without the %s profile's MCP servers, plugins and approvals",
    (kind) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const deviceHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-helper-home-" });
        const h = yield* makeHarness(kind === "device" ? { deviceHome } : { signedIn: true });
        const profile = kind === "device" ? path.join(deviceHome, ".gemini") : h.profileDirectory;
        const app = kind === "device" ? "antigravity-cli" : "antigravity-acp";
        yield* fs.makeDirectory(path.join(profile, "config", "plugins", "custom"), {
          recursive: true,
        });
        yield* fs.makeDirectory(path.join(profile, app), { recursive: true });
        yield* fs.writeFileString(
          path.join(profile, "config", "mcp_config.json"),
          '{"mcpServers":{"server":{"command":"do-not-run"}}}',
        );
        yield* fs.writeFileString(
          path.join(profile, "config", "hooks.json"),
          '{"hooks":{"PreInvocation":[{"command":"do-not-run"}]}}',
        );
        const approvals = '{"permissions":{"allow":["run_command"]}}';
        yield* fs.writeFileString(path.join(profile, app, "settings.json"), approvals);
        yield* fs.writeFileString(path.join(profile, app, "antigravity-oauth-token"), "sign-in");
        yield* h.refresh();
        expect((yield* h.instance.snapshot.getSnapshot).supportsTextGeneration).toBe(true);
        const before = h.launches.length;

        yield* h.instance.textGeneration
          .generateThreadTitle({
            cwd: h.profileDirectory,
            message: "Name this thread",
            modelSelection: { instanceId: h.instance.instanceId, model: "gemini-test-low" },
          })
          .pipe(Effect.ignore);

        const launch = h.launches.slice(before).find((candidate) => candidate.agent);
        const helperProfile = launch?.args[2] ?? "";
        expect(helperProfile).not.toBe(profile);
        expect(launch?.args[4]).toBe(app);
        expect(launch?.profileEntries.toSorted()).toEqual([
          app,
          `${app}/antigravity-oauth-token`,
          ...(kind === "private" ? [`${app}/settings.json`] : []),
        ]);
        expect(yield* launch!.handle.isRunning).toBe(false);
        expect(yield* fs.exists(helperProfile)).toBe(false);
        expect(yield* fs.readFileString(path.join(profile, app, "antigravity-oauth-token"))).toBe(
          "sign-in",
        );
      }),
  );

  it.effect.skipIf(windowsHost)(
    "removes runtime temp directories left by a previous server on create",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const instanceId = ProviderInstanceId.make("antigravity-orphan-sweep");
        const directories = yield* resolveAntigravityInstanceDirectories(
          config.stateDir,
          instanceId,
          process.cwd(),
        );
        const legacyRoot = path.join(directories.privateProfile, "antigravity-acp", "tmp");
        for (const root of [directories.runtimeTemp, legacyRoot]) {
          const orphan = path.join(root, "run-orphan", "_MEI123", "google3");
          yield* fs.makeDirectory(orphan, { recursive: true });
          yield* fs.writeFileString(path.join(orphan, "payload.bin"), "stale");
        }
        yield* AntigravityDriver.create({
          instanceId,
          displayName: "Sweep",
          enabled: false,
          config: AntigravityDriver.defaultConfig(),
          environment: [],
        }).pipe(
          Effect.provideService(
            AntigravityInstallation.AntigravityInstallation,
            makeTestInstallation(config.stateDir),
          ),
        );
        expect(yield* fs.exists(directories.runtimeTemp)).toBe(false);
        expect(yield* fs.exists(legacyRoot)).toBe(false);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "discovers thinking levels when the default model has no effort selector",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          environment: [
            { name: "T3_ACP_ANTIGRAVITY_THOUGHT_LEVEL", value: "1" },
            { name: "T3_ACP_ANTIGRAVITY_DEFAULT_WITHOUT_THOUGHT_LEVEL", value: "1" },
          ],
        });
        yield* h.refresh();

        const { models } = yield* h.instance.snapshot.getSnapshot;
        expect(models.find((model) => model.slug === "gemini-test-low")).toMatchObject({
          isDefault: true,
          aliases: [ANTIGRAVITY_DEFAULT_MODEL],
          capabilities: { optionDescriptors: [] },
        });
        expect(models.find((model) => model.slug === "gemini-test-high")).toMatchObject({
          capabilities: {
            optionDescriptors: [
              {
                id: "thought_level",
                currentValue: "medium",
                options: [{ id: "low" }, { id: "medium" }, { id: "high" }],
              },
            ],
          },
        });
        expect(
          (yield* h.readRequests)
            .filter((request) => request.method === "session/set_config_option")
            .map((request) => [request.params?.configId, request.params?.value]),
        ).toEqual([
          ["model", "gemini-test-high"],
          ["model", "gemini-test-low"],
        ]);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "shows and requests the listed family of a runtime 1.3 manifest default for the default alias",
    () =>
      Effect.gen(function* () {
        // The mock agent starts on `gemini-test-low` and also lists `gemini-test-high`.
        const h = yield* makeHarness({ defaultChatModel: "gemini-test-high-high" });
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(
          snapshot.models
            .filter((model) => model.isDefault || model.aliases !== undefined)
            .map((model) => [model.slug, model.aliases]),
        ).toEqual([["gemini-test-high", [ANTIGRAVITY_DEFAULT_MODEL]]]);

        const threadId = ThreadId.make("thread-antigravity-default-alias");
        const modelSelection = {
          instanceId: h.instance.instanceId,
          model: ANTIGRAVITY_DEFAULT_MODEL,
        };
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-default-" }),
        });
        const refreshRequestCount = (yield* h.readRequests).length;
        const session = yield* h.instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-default-alias"),
          modelSelection,
          runtimePolicy,
        });
        yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
        const requests = yield* h.readRequests;
        const modelRequests = (from: number, to?: number) =>
          requests
            .slice(from, to)
            .filter(
              (request) =>
                request.method === "session/set_config_option" &&
                request.params?.configId === "model",
            )
            .map((request) => request.params?.value);
        // The refresh probe returns to the model the agent started on.
        expect(modelRequests(0, refreshRequestCount)).toEqual([
          "gemini-test-high",
          "gemini-test-low",
        ]);
        expect(modelRequests(refreshRequestCount)).toEqual(["gemini-test-high"]);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "keeps catalog default thinking levels when a chat session selects another level",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          environment: [
            { name: "T3_ACP_ANTIGRAVITY_THOUGHT_LEVEL", value: "1" },
            { name: "T3_ACP_RESUME_THOUGHT_LEVEL", value: "xhigh" },
          ],
        });
        yield* h.refresh();
        const levelOf = (snapshot: ServerProvider, slug: string) => {
          const option = snapshot.models
            .find((model) => model.slug === slug)
            ?.capabilities?.optionDescriptors?.find(
              (descriptor) => descriptor.id === "thought_level",
            );
          return option?.type === "select" ? option.currentValue : undefined;
        };

        const refreshed = yield* h.instance.snapshot.getSnapshot;
        expect(levelOf(refreshed, "gemini-test-low")).toBe("high");
        expect(levelOf(refreshed, "gemini-test-high")).toBe("medium");

        const threadId = ThreadId.make("thread-antigravity-thought-level");
        const xhighSelection = {
          instanceId: h.instance.instanceId,
          model: "gemini-test-low",
          options: [{ id: "thought_level", value: "xhigh" }],
        };
        const nativeSessionId = yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-thought-" });
            const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-thought-level",
              ),
              modelSelection: xhighSelection,
              runtimePolicy,
            });
            const providerThread = yield* session.ensureThread({
              threadId,
              modelSelection: xhighSelection,
              runtimePolicy,
            });
            const now = yield* DateTime.now;
            yield* session.startTurn({
              appThread: {
                createdBy: "user",
                creationSource: "web",
                id: threadId,
                projectId: ProjectId.make("project-antigravity-thought-level"),
                title: "Antigravity thought level",
                providerInstanceId: h.instance.instanceId,
                modelSelection: xhighSelection,
                runtimeMode: "approval-required",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: providerThread.id,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
              threadId,
              runId: RunId.make("run-antigravity-thought-level"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("attempt-antigravity-thought-level"),
              rootNodeId: NodeId.make("node-antigravity-thought-level"),
              providerThread,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: MessageId.make("message-antigravity-thought-level"),
                text: "Say ok.",
                attachments: [],
              },
              modelSelection: xhighSelection,
              runtimePolicy,
            });
            yield* session.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runDrain,
            );
            const nativeId = providerThread.nativeThreadRef?.nativeId;
            if (!nativeId) {
              return yield* Effect.die("Expected Antigravity session to have a native thread id");
            }
            return nativeId;
          }),
        );

        const afterLiveSession = yield* h.instance.snapshot.getSnapshot;
        expect(levelOf(afterLiveSession, "gemini-test-low")).toBe("high");
        expect(levelOf(afterLiveSession, "gemini-test-high")).toBe("medium");
        expect(
          afterLiveSession.models.find((model) => model.slug === "gemini-test-low")?.isDefault,
        ).toBe(true);
        expect(
          (yield* h.readRequests)
            .filter(
              (request) =>
                request.method === "session/set_config_option" &&
                request.params?.configId === "thought_level",
            )
            .map((request) => request.params?.value),
        ).toEqual(["xhigh"]);

        // Resuming a session whose saved level is xhigh must also keep the catalog default.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({
              prefix: "t3-ag-thought-resume-",
            });
            const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const resumed = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-thought-level-resumed",
              ),
              modelSelection: xhighSelection,
              runtimePolicy,
              initialNativeThreadId: nativeSessionId,
            });
            yield* resumed.ensureThread({
              threadId,
              modelSelection: xhighSelection,
              runtimePolicy,
            });
          }),
        );
        expect(levelOf(yield* h.instance.snapshot.getSnapshot, "gemini-test-low")).toBe("high");
        yield* h.assertClosed;
      }),
  );

  const usageLimitsMatching = Effect.fn("usageLimitsMatching")(function* (
    h: {
      readonly instance: {
        readonly snapshot: {
          readonly getSnapshot: Effect.Effect<ServerProvider>;
          readonly streamChanges: Stream.Stream<ServerProvider>;
        };
      };
    },
    matches: (limits: NonNullable<ServerProvider["usageLimits"]>) => boolean = () => true,
  ) {
    const published = (snapshot: ServerProvider) =>
      snapshot.usageLimits !== undefined && matches(snapshot.usageLimits);
    // Subscribe before reading so a publish between the two is not missed.
    const pull = yield* Stream.toPull(
      h.instance.snapshot.streamChanges.pipe(Stream.filter(published)),
    );
    const current = yield* h.instance.snapshot.getSnapshot;
    if (published(current)) return current;
    const [next] = yield* pull;
    if (!next) return yield* Effect.die("Antigravity did not publish usage limits.");
    return next;
  });

  it.effect.skipIf(windowsHost)(
    "uses the unified SSH sign-in for ACP, status and usage on a user bus without Secret Service",
    () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) !== "linux") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const deviceHome = yield* fs.makeTempDirectoryScoped();
        const cli = path.join(deviceHome, ".gemini", "antigravity-cli");
        yield* fs.makeDirectory(cli, { recursive: true });
        yield* fs.writeFileString(path.join(cli, "antigravity-oauth-token-unified"), "fixture");
        const h = yield* makeHarness({
          deviceHome,
          noSecretService: true,
          usageVersion: "1.6.1",
          environment: [
            { name: "DBUS_SESSION_BUS_ADDRESS", value: "" },
            { name: "XDG_RUNTIME_DIR", value: "" },
          ],
        });
        yield* h.refresh();
        const snapshot = yield* usageLimitsMatching(h);
        expect(snapshot.usageLimits?.windows).toHaveLength(1);
        for (const command of ["acp", "usage", "login"]) {
          const launch = h.launches.find(({ args }) => args[0] === command);
          expect(launch?.environment.HOME).toBe(deviceHome);
          expect(launch?.environment.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
        }
      }),
  );

  it.effect.skipIf(windowsHost)("does not run agy usage when usage access is denied", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        usageAccess: Effect.succeed(false),
        signedIn: true,
        usageVersion: "1.5.22",
      });
      const snapshot = yield* usageLimitsMatching(h);
      expect(snapshot.usageLimits?.needsUsageAccess).toBe(true);
      expect(h.launches.filter((launch) => launch.args[0] === "usage")).toEqual([]);
      yield* h.assertClosed;
    }),
  );

  it.effect.skipIf(windowsHost)("shows no limits notice after the user turns usage off", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ savedUsageAccess: "denied" });
      const provider = yield* h.instance.snapshot.refresh;
      expect(provider).toMatchObject({ enabled: true, installed: true });
      expect(
        collectLimitNotices(
          new Map([
            [
              EnvironmentId.make("env-a"),
              {
                entry: { target: { label: "Laptop" } },
                serverConfig: { providers: [provider] },
              },
            ],
          ]),
        ),
      ).toEqual([]);
      yield* h.assertClosed;
    }),
  );

  it.effect.skipIf(windowsHost)("keeps API-key limits unsupported without asking for access", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        config: { authMethod: "gemini-api-key", apiKey: "test-key" },
        usageAccess: Effect.succeed(false),
        signedIn: true,
        usageVersion: "1.5.22",
      });
      yield* h.refresh();
      const snapshot = yield* usageLimitsMatching(h);
      expect(snapshot.usageLimits?.unavailable?.reason).toBe("unsupported");
      expect(snapshot.usageLimits?.needsUsageAccess).toBeUndefined();
      expect(h.launches.filter((launch) => launch.args[0] === "usage")).toEqual([]);
      yield* h.assertClosed;
    }),
  );

  it.effect.skipIf(windowsHost)("stops reading usage as soon as usage access is denied", () =>
    Effect.gen(function* () {
      let allowed = true;
      const h = yield* makeHarness({
        usageAccess: Effect.sync(() => allowed),
        signedIn: true,
        usageVersion: "1.5.22",
        usageStdout: JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.5 }],
                },
              ],
            },
          },
        }),
      });
      const usageArgs = () =>
        h.launches.filter((launch) => launch.args[0] === "usage").map((launch) => launch.args);
      // iglo.code reads limits only for a signed-in session, which a refresh confirms.
      yield* h.refresh();
      const before = yield* usageLimitsMatching(h);
      expect(before.usageLimits?.windows.map((window) => window.id)).toEqual(["gemini-weekly"]);
      expect(usageArgs()).toEqual([["usage", "--json"]]);

      allowed = false;
      // A failed health check cannot publish limits, so it must not be what clears them.
      h.controls.failResolution = true;
      // What the registry runs when the permission changes; the clock stays inside the throttle.
      yield* h.instance.snapshot.refreshUsage!({ fresh: true });
      const after = yield* usageLimitsMatching(h, (limits) => limits.needsUsageAccess === true);
      expect(after.usageLimits?.windows).toEqual([]);
      expect(usageArgs()).toEqual([["usage", "--json"]]);
      yield* h.assertClosed;
    }),
  );
});
