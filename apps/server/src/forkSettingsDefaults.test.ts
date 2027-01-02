import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CLIENT_SETTING_SCOPES,
  SERVER_SETTING_SCOPES,
  sharedSettingKeys,
} from "@t3tools/contracts/settingScopes";
import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  type VoiceAudioChoice,
} from "@t3tools/contracts/settings";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  FORK_SERVER_DEFAULTS_STEPS,
  type ForkServerDefaultsStep,
  withForkServerDefaults,
} from "@t3tools/contracts/forkSettingsDefaults";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { assert, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as FleetSettings from "./FleetSettings.ts";

import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import {
  FORK_SERVER_DEFAULTS_VERSION,
  forkDefaultsVersionPath,
  withForkSettingsDefaults,
} from "./forkSettingsDefaults.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "./serverSettings.ts";

const makeServerSettingsLayer = (
  baseDir: string,
  options?: {
    readonly fleet?: HttpClient.HttpClient;
    readonly policy?: ManagedPolicyDocument;
    readonly steps?: ReadonlyArray<ForkServerDefaultsStep>;
  },
) => {
  const configLayer = ServerConfig.layerTest(process.cwd(), baseDir);
  return withForkSettingsDefaults(ServerSettingsModule.layer, options?.steps).pipe(
    Layer.provide(
      options?.fleet
        ? FleetSettings.layer.pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, options.fleet)),
          )
        : Layer.empty,
    ),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest(options?.policy)),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(NodeCrypto.layer),
  );
};

it.effect("applies v1 fork defaults on a fresh server and persists the version marker", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "iglo-fork-defaults-fresh-" });

    yield* Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      yield* service.start;
      const settings = yield* service.getSettings;

      assert.strictEqual(settings.defaultThreadEnvMode, "worktree");
      assert.strictEqual(settings.reviewGuidesEnabled, true);
      assert.strictEqual(settings.defaultAutoPull, true);
      assert.strictEqual(settings.storageCleanup.worktreeOnDelete, true);
      assert.strictEqual(settings.storageCleanup.worktreeOnMerge, true);
      assert.strictEqual(settings.storageCleanup.worktreeAfterDays, 2);
      assert.strictEqual(settings.storageCleanup.worktreeSettledAfterDays, 1);
      assert.strictEqual(settings.storageCleanup.worktreeKeepWhen, "save-changes");
      assert.strictEqual(settings.storageCleanup.worktreeUnchanged, true);
      assert.strictEqual(settings.branchNamingMode, "custom");
      assert.strictEqual(
        settings.branchNameInstructions,
        'Use "iglo-code/" followed by the issue ID and a short description.',
      );
      assert.strictEqual(settings.workflowsEnabled, true);
      assert.strictEqual(settings.promptSuggestionsEnabled, true);
      assert.strictEqual(settings.autoResumeLimitedThreads, true);
      assert.strictEqual(settings.idleCompaction, "beforeCacheExpires");
      assert.strictEqual(settings.compactIdleThreads, true);

      const versionRaw = yield* fs.readFileString(
        forkDefaultsVersionPath(config.settingsPath, path),
      );
      assert.strictEqual(versionRaw.trim(), String(FORK_SERVER_DEFAULTS_VERSION));
    }).pipe(Effect.provide(makeServerSettingsLayer(baseDir)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("applies fork defaults once on an existing server and preserves later manual edits", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "iglo-fork-defaults-existing-" });
    const { settingsPath } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
    yield* fs.makeDirectory(path.dirname(settingsPath), { recursive: true });

    yield* fs.writeFileString(
      settingsPath,
      JSON.stringify({
        worktreesDirectory: "/custom/worktrees",
        defaultThreadEnvMode: "local",
        storageCleanup: { logsAfterDays: 14 },
        idleCompaction: "onReturn",
      }),
    );

    // First boot applies v1 defaults while keeping unrelated settings, then user toggles two off.
    yield* Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* service.start;
      const initial = yield* service.getSettings;
      assert.strictEqual(initial.worktreesDirectory, "/custom/worktrees");
      assert.strictEqual(initial.storageCleanup.logsAfterDays, 14);
      assert.strictEqual(initial.defaultThreadEnvMode, "worktree");
      assert.strictEqual(initial.workflowsEnabled, true);
      assert.strictEqual(initial.defaultAutoPull, true);
      // Fork defaults replace a choice the user saved before them.
      assert.strictEqual(initial.idleCompaction, "beforeCacheExpires");
      assert.strictEqual(initial.compactIdleThreads, true);

      yield* service.updateSettings({
        workflowsEnabled: false,
        defaultAutoPull: false,
        branchNameInstructions: "Use custom/",
      });
    }).pipe(Effect.provide(makeServerSettingsLayer(baseDir)));

    // Second boot sees the version marker and keeps the user's manual edits intact.
    yield* Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* service.start;
      const reloaded = yield* service.getSettings;
      assert.strictEqual(reloaded.worktreesDirectory, "/custom/worktrees");
      assert.strictEqual(reloaded.workflowsEnabled, false);
      assert.strictEqual(reloaded.defaultAutoPull, false);
      assert.strictEqual(reloaded.branchNameInstructions, "Use custom/");
    }).pipe(Effect.provide(makeServerSettingsLayer(baseDir)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ignores corrupt settings.json and skips managed policy locked paths", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "iglo-fork-defaults-guards-" });
    const { settingsPath } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
    const versionPath = forkDefaultsVersionPath(settingsPath, path);
    yield* fs.makeDirectory(path.dirname(settingsPath), { recursive: true });

    // Corrupt settings file must stay untouched and must not mark fork defaults as applied.
    yield* fs.writeFileString(settingsPath, "{ invalid json");
    yield* Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* service.start;
      assert.strictEqual(yield* fs.readFileString(settingsPath), "{ invalid json");
      assert.strictEqual(yield* fs.exists(versionPath), false);
    }).pipe(Effect.provide(makeServerSettingsLayer(baseDir)));

    // Once repaired, startup applies unlocked defaults and respects locked managed policy paths.
    yield* fs.writeFileString(settingsPath, "{}\n");
    const policy: ManagedPolicyDocument = {
      schemaVersion: 1,
      organization: "Test Org",
      settings: {
        workflowsEnabled: { value: false, locked: true },
        defaultThreadEnvMode: { value: "local", locked: true },
      },
    };
    yield* Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* service.start;
      const settings = yield* service.getSettings;
      assert.strictEqual(settings.workflowsEnabled, false);
      assert.strictEqual(settings.defaultThreadEnvMode, "local");
      assert.strictEqual(settings.storageCleanup.worktreeAfterDays, 2);
      assert.strictEqual(settings.defaultAutoPull, true);
      assert.strictEqual(settings.storageCleanup.worktreeOnMerge, true);
    }).pipe(Effect.provide(makeServerSettingsLayer(baseDir, { policy })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("applies only steps newer than the recorded version", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "iglo-fork-defaults-steps-" });
    const { settingsPath } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
    const versionPath = forkDefaultsVersionPath(settingsPath, path);
    yield* fs.makeDirectory(path.dirname(settingsPath), { recursive: true });
    yield* fs.writeFileString(settingsPath, JSON.stringify({ workflowsEnabled: false }));
    yield* fs.writeFileString(versionPath, "1\n");

    const steps = [
      { version: 1, patch: { workflowsEnabled: true } },
      { version: 2, patch: { promptSuggestionsEnabled: true } },
    ];
    yield* Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* service.start;
      const settings = yield* service.getSettings;
      assert.strictEqual(settings.workflowsEnabled, false);
      assert.strictEqual(settings.promptSuggestionsEnabled, true);
      assert.strictEqual((yield* fs.readFileString(versionPath)).trim(), "2");
    }).pipe(Effect.provide(makeServerSettingsLayer(baseDir, { steps })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("Settings resets to what the server applies", () => {
  const applied = FORK_SERVER_DEFAULTS_STEPS.reduce(
    (settings, step) => applyServerSettingsPatch(settings, step.patch),
    DEFAULT_SERVER_SETTINGS,
  );
  const shown = withForkServerDefaults(DEFAULT_SERVER_SETTINGS);
  for (const key of new Set(
    FORK_SERVER_DEFAULTS_STEPS.flatMap((step) => Object.keys(step.patch)),
  )) {
    assert.deepStrictEqual(
      shown[key as keyof typeof shown],
      applied[key as keyof typeof applied],
      key,
    );
  }
});

it.effect("uses the fleet snapshot, protects credentials and rejects unconfirmed edits", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "iglo-fleet-" });
    const { settingsPath } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
    yield* fs.makeDirectory(path.dirname(settingsPath), { recursive: true });
    yield* fs.writeFileString(
      path.join(baseDir, "fleet.json"),
      JSON.stringify({
        url: "https://config.example.ts.net",
        token: "a".repeat(32),
      }),
    );
    yield* fs.writeFileString(
      settingsPath,
      JSON.stringify({
        environmentName: "laptop",
        responseStreamingMode: "paragraph",
        pullRequestMergeMethod: "squash",
        clientPreferences: { wordWrap: false, voiceMicrophone: "local-mic" },
        providerInstances: {
          work: {
            driver: "codex",
            displayName: "Work",
            config: { binaryPath: "local-path" },
            environment: [{ name: "API_KEY", value: "private-value", sensitive: true }],
          },
        },
        cloudSpeechCredentials: { openai: "private-key" },
      }),
    );
    let available = true;
    const requests: string[] = [];
    const fleet = HttpClient.make((request) =>
      Effect.sync(() => {
        if (request.body._tag === "Uint8Array")
          requests.push(new TextDecoder().decode(request.body.body));
        return HttpClientResponse.fromWeb(
          request,
          available
            ? Response.json({
                version: 1,
                values: {
                  "client.language": "pl",
                  "client.wordWrap": "future-value",
                  "client.voiceMicrophone": "other-mic",
                  "shared.responseStreamingMode": "future-mode",
                  "shared.pullRequestMergeMethod": null,
                  "host.accounts": {
                    work: {
                      driver: "codex",
                      displayName: "Office",
                      usageAccess: "denied",
                      config: { binaryPath: "unsafe" },
                    },
                    extra: { driver: "codex", usageAccess: "future-access" },
                  },
                  "shared.defaultAutoPull": false,
                  "shared.environmentName": "other",
                  "shared.trustTailnetDevices": false,
                  "shared.cloudSpeechCredentials": { openai: "foreign-key" },
                },
              })
            : new Response(null, { status: 503 }),
        );
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* service.start;
      const snapshot = yield* service.getSettings;
      assert.strictEqual(snapshot.defaultAutoPull, false);
      assert.strictEqual(snapshot.responseStreamingMode, "paragraph");
      assert.isNull(snapshot.pullRequestMergeMethod);
      assert.strictEqual(snapshot.clientPreferences?.wordWrap, false);
      assert.strictEqual(snapshot.clientPreferences?.voiceMicrophone, "local-mic");
      assert.include(requests[0]!, "host.voiceMicrophone");
      assert.notInclude(requests[0]!, "client.voiceMicrophone");
      assert.strictEqual(snapshot.environmentName, "laptop");
      assert.strictEqual(snapshot.trustTailnetDevices, true);
      assert.strictEqual(snapshot.clientPreferences?.language, "pl");
      assert.strictEqual(snapshot.cloudSpeechCredentials.openai, "private-key");
      const work = snapshot.providerInstances[ProviderInstanceId.make("work")];
      assert.strictEqual(work?.displayName, "Office");
      assert.strictEqual(work?.usageAccess, "denied");
      assert.deepEqual(work?.config, { binaryPath: "local-path" });
      assert.strictEqual(work?.environment?.[0]?.value, "private-value");
      assert.deepEqual(Object.keys(snapshot.providerInstances), ["work"]);
      assert.include(requests[0]!, "host.accounts");
      assert.notInclude(requests[0]!, "API_KEY");
      assert.notInclude(requests[0]!, "local-path");
      assert.notInclude(requests[0]!, "private-value");
      assert.include(requests[0]!, "host.environmentName");
      assert.notInclude(requests[0]!, "private-key");
      assert.notInclude(requests[0]!, "cloudSpeechCredentials");
      available = false;
      const error = yield* Effect.flip(
        service.updateSettings({ clientPreferences: { language: "de" } }),
      );
      assert.strictEqual(error.operation, "fleet-sync");
      const revoked = yield* service.updateSettings({ trustTailnetDevices: false });
      assert.strictEqual(revoked.trustTailnetDevices, false);
      const denied = yield* Effect.flip(service.updateSettings({ trustTailnetDevices: true }));
      assert.strictEqual(denied.operation, "fleet-sync");
      available = true;
      yield* service.updateSettings({ branchNamePrefix: "test" });
      assert.include(requests.at(-2)!, '"operation":"import"');
      assert.include(requests.at(-1)!, '"operation":"write"');
      assert.strictEqual((yield* service.getSettings).trustTailnetDevices, false);
      assert.strictEqual((yield* service.getSettings).clientPreferences?.language, "pl");
    }).pipe(Effect.provide(makeServerSettingsLayer(baseDir, { fleet })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

/** The central store: a write replaces, an import only fills missing keys, `host.` keys are private. */
const makeFleetStore = () => {
  let offline = false;
  const stored: Record<string, Record<string, unknown>> = { "*": {} };
  const scopeOf = (host: string, key: string) =>
    (stored[key.startsWith("host.") ? host : "*"] ??= {});
  let version = 0;
  const clientFor = (host: string) =>
    HttpClient.make((request) =>
      Effect.sync(() => {
        const body =
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : {};
        const values = Object.entries(body.values ?? {});
        const invalid = values.some(([key]) => !/^(shared|host|client)\.[a-zA-Z0-9]+$/.test(key));
        if (offline || invalid) {
          const status = offline ? 503 : 400;
          return HttpClientResponse.fromWeb(request, new Response(null, { status }));
        }
        for (const [key, value] of values) {
          const scope = scopeOf(host, key);
          if (body.operation === "import" && Object.hasOwn(scope, key)) continue;
          scope[key] = value;
          version += 1;
        }
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ version, values: { ...stored["*"], ...stored[host] } }),
        );
      }),
    );
  return {
    clientFor,
    shared: () => structuredClone(stored["*"]!),
    setOffline: (value: boolean) => {
      offline = value;
    },
  };
};

const startFleetServer = Effect.fn(function* (
  store: ReturnType<typeof makeFleetStore>,
  host: string,
  saved: object = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "iglo-fleet-" });
  const { settingsPath } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
  yield* fs.makeDirectory(path.dirname(settingsPath), { recursive: true });
  yield* fs.writeFileString(settingsPath, JSON.stringify(saved));
  yield* fs.writeFileString(
    path.join(baseDir, "fleet.json"),
    JSON.stringify({ url: "https://config.example.ts.net", token: "a".repeat(32) }),
  );
  const context = yield* Layer.build(
    makeServerSettingsLayer(baseDir, { fleet: store.clientFor(host) }),
  );
  const service = Context.get(context, ServerSettingsModule.ServerSettingsService);
  yield* service.start;
  return { service, settingsPath };
});

const sharedServerKeys = sharedSettingKeys(SERVER_SETTING_SCOPES);
const sharedClientKeys = sharedSettingKeys(CLIENT_SETTING_SCOPES);
const serverDefaults = withForkServerDefaults(DEFAULT_SERVER_SETTINGS);
const notDefault = (settings: ServerSettings) => [
  ...sharedServerKeys.filter((key) => !Equal.equals(settings[key], serverDefaults[key])),
  ...sharedClientKeys
    .filter((key) => !Equal.equals(settings.clientPreferences?.[key], DEFAULT_CLIENT_SETTINGS[key]))
    .map((key) => `client.${key}`),
];
const everySharedSetting = [...sharedServerKeys, ...sharedClientKeys.map((key) => `client.${key}`)];
const sharedOf = (settings: ServerSettings) => ({
  memory: settings.memory.enabled,
  ...Struct.pick(settings, sharedServerKeys),
  clientPreferences: Struct.pick(settings.clientPreferences ?? {}, sharedClientKeys),
});

const cleared = (record: object) =>
  Object.fromEntries(Object.keys(record).map((key) => [key, null]));

/** A generated value that differs from the default and survives being saved. */
const sampleChange = Effect.fn(function* (
  key: string,
  schema: Schema.Codec<unknown, unknown>,
  current: unknown,
) {
  const samples = yield* Arbitrary.sampleEffect(Arbitrary.schema(Schema.toType(schema)), {
    count: 50,
    seed: 1,
  });
  const saved = Schema.decodeUnknownOption(schema);
  const encode = Schema.encodeUnknownOption(schema);
  const value = samples.find(
    (sample) =>
      sample !== undefined &&
      sample !== null &&
      !Equal.equals(sample, current) &&
      Equal.equals(Option.flatMap(encode(sample), saved), Option.some(sample)),
  );
  assert.isDefined(value, `no sample value for "${key}"`);
  return [key, value] as const;
});

const receives = Effect.fn(function* (
  service: ServerSettingsModule.ServerSettingsService["Service"],
  matches: (settings: ServerSettings) => boolean,
) {
  const received = yield* service.streamChanges.pipe(
    Stream.filter(matches),
    Stream.runHead,
    Effect.forkChild({ startImmediately: true }),
  );
  yield* TestClock.adjust("5 seconds");
  assert.isTrue(Option.isSome(yield* Fiber.join(received)));
});

// Driven by the scope tables: a setting marked "shared" is covered without touching this test.
it.effect("every shared setting reaches clean clients on this server and on a linked one", () =>
  Effect.gen(function* () {
    const store = makeFleetStore();
    const { service: first } = yield* startFleetServer(store, "first");
    const { service: second } = yield* startFleetServer(store, "second");
    assert.deepStrictEqual(store.shared(), {}, "a server without choices imports nothing");

    const serverPatch = Object.fromEntries(
      yield* Effect.forEach(sharedServerKeys, (key) =>
        sampleChange(key, ServerSettings.fields[key], serverDefaults[key]),
      ),
    );
    const clientPreferences = Object.fromEntries(
      yield* Effect.forEach(sharedClientKeys, (key) =>
        sampleChange(key, ClientSettingsSchema.fields[key], DEFAULT_CLIENT_SETTINGS[key]),
      ),
    );
    yield* first.updateSettings({ ...serverPatch, memory: { enabled: false }, clientPreferences });
    const changed = yield* first.getSettings;
    assert.deepStrictEqual(notDefault(changed), everySharedSetting);
    // Shortcuts reach clients with the keybindings config instead.
    assert.deepStrictEqual(
      notDefault(
        ServerSettingsModule.redactServerSettingsForClient(changed, { secretReferences: true }),
      ),
      everySharedSetting.filter((key) => key !== "fleetKeybindings"),
    );
    const isChanged = (settings: ServerSettings) =>
      Equal.equals(sharedOf(settings), sharedOf(changed));
    yield* receives(second, isChanged);

    const before = store.shared();
    const { service: clean } = yield* startFleetServer(store, "clean");
    assert.deepStrictEqual(sharedOf(yield* clean.getSettings), sharedOf(changed));
    assert.deepStrictEqual(store.shared(), before, "a clean server overwrites nothing");

    yield* second.updateSettings({
      ...Struct.pick(serverDefaults, sharedServerKeys),
      favorites: [],
      providerModelPreferences: {},
      fleetKeybindings: [],
      memory: { enabled: true },
      // A patch merges these per entry, and null removes one.
      usagePriceOverrides: cleared(changed.usagePriceOverrides),
      usageModelAliases: cleared(changed.usageModelAliases),
      clientPreferences: Struct.pick(DEFAULT_CLIENT_SETTINGS, sharedClientKeys),
    });
    const reset = sharedOf(yield* second.getSettings);
    yield* receives(first, (settings) => Equal.equals(sharedOf(settings), reset));
    assert.deepStrictEqual(
      notDefault(yield* second.getSettings),
      // Empty after a reset where the default is "never set", and the other server settings have no way back.
      [
        "fleetKeybindings",
        "favorites",
        "providerModelPreferences",
        "offeredSourceControlProviders",
        "usageModelFilter",
        // Entries are only added to these, and the oldest ones expire.
        "client.expandedSections",
        "client.dismissedNotices",
      ],
    );
    assert.isTrue(reset.memory);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("the first host to import a setting wins and the other host's value is kept", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const store = makeFleetStore();
    const { service: first } = yield* startFleetServer(store, "first");
    yield* startFleetServer(store, "second", {
      captainsEnabled: true,
      clientPreferences: { language: "pl" },
    });
    yield* receives(first, (settings) => settings.captainsEnabled);

    const late = yield* startFleetServer(store, "late", {
      disabledSkills: ["late-skill"],
      clientPreferences: { language: "de", foldBackgroundUpdates: true },
    });
    const settings = yield* late.service.getSettings;
    assert.strictEqual(settings.clientPreferences?.language, "pl");
    assert.deepStrictEqual(store.shared(), {
      "shared.captainsEnabled": true,
      "shared.disabledSkills": ["late-skill"],
      "client.language": "pl",
      "client.foldBackgroundUpdates": true,
    });
    const kept = yield* fs.readFileString(
      path.join(path.dirname(late.settingsPath), "fleet-replaced-settings.json"),
    );
    assert.deepStrictEqual(JSON.parse(kept), { "client.language": "de" });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a default saved on one host does not claim a setting from a host with a choice", () =>
  Effect.gen(function* () {
    const store = makeFleetStore();
    yield* startFleetServer(store, "first", {
      clientPreferences: { language: DEFAULT_CLIENT_SETTINGS.language },
    });
    assert.deepStrictEqual(store.shared(), {});
    yield* startFleetServer(store, "second", {
      clientPreferences: { language: "de" },
    });
    assert.deepStrictEqual(store.shared(), { "client.language": "de" });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps a replaced value when the first exchange with the store is a write", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const store = makeFleetStore();
    yield* startFleetServer(store, "first", {
      branchNamePrefix: "fleet",
      clientPreferences: { language: "pl" },
    });
    store.setOffline(true);
    const { service, settingsPath } = yield* startFleetServer(store, "second", {
      branchNamePrefix: "own",
      clientPreferences: { language: "de" },
    });
    store.setOffline(false);
    yield* service.updateSettings({ branchNamePrefix: "edited" });
    const settings = yield* service.getSettings;
    assert.strictEqual(settings.clientPreferences?.language, "pl");
    assert.strictEqual(store.shared()["shared.branchNamePrefix"], "edited");
    const kept = yield* fs.readFileString(
      path.join(path.dirname(settingsPath), "fleet-replaced-settings.json"),
    );
    assert.deepStrictEqual(JSON.parse(kept), { "client.language": "de" });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps sections folded on two linked servers that have not heard of each other", () =>
  Effect.gen(function* () {
    const store = makeFleetStore();
    const { service: first } = yield* startFleetServer(store, "first");
    store.setOffline(true);
    const { service: second } = yield* startFleetServer(store, "second", {
      clientPreferences: { expandedSections: { settled: false, snoozed: true } },
    });
    store.setOffline(false);
    yield* first.updateSettings({ clientPreferences: { expandedSections: { settled: true } } });
    const saved = yield* second.updateSettings({
      clientPreferences: { expandedSections: { working: false } },
    });
    assert.deepEqual(saved.clientPreferences?.expandedSections, {
      settled: true,
      snoozed: true,
      working: false,
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("shares one voice choice between linked environments", () =>
  Effect.gen(function* () {
    const store = makeFleetStore();
    const { service: first } = yield* startFleetServer(store, "first");
    const { service: second } = yield* startFleetServer(store, "second");
    const chose = (choice: VoiceAudioChoice) => (settings: ServerSettings) =>
      Equal.equals(settings.clientPreferences?.voiceAudioChoice, choice);
    const picked = { id: "grant", destination: { kind: "device" as const } };
    yield* first.updateSettings({ clientPreferences: { voiceAudioChoice: picked } });
    yield* receives(second, chose(picked));
    yield* second.updateSettings({ clientPreferences: { voiceAudioChoice: "off" } });
    yield* receives(first, chose("off"));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
