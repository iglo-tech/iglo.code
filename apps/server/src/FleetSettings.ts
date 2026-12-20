import {
  ClientPreferences,
  ProviderInstanceConfig,
  ProviderInstanceId,
  ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
  globalIdleCompaction,
} from "@t3tools/contracts";
import { isLocalLoopbackHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ServerConfig from "./config.ts";

// An explicit allowlist at both boundaries keeps new credential and executable fields local.
const shared = [
  "fleetKeybindings",
  "favorites",
  "providerModelPreferences",
  "worktreeCleanup",
  "storageCleanup",
  "fastWorktreeCheckout",
  "responseStreamingMode",
  "agentFeedback",
  "enableProviderUpdateChecks",
  "continueThreadsAfterServerUpdate",
  "keepAwakeWhileAgentsWork",
  "speechModelId",
  "speechAcceleration",
  "speechModelUnloadTimeout",
  "speechPostProcessingModelSelection",
  "defaultAutoPull",
  "defaultModelSelection",
  "fallbackModelSelection",
  "githubStarPromptDismissed",
  "sidebarAutoSettleAfterDays",
  "idleBackgroundWorkStopAfterMinutes",
  "idleCompaction",
  "contextRotationRatio",
  "snoozeLimitedThreads",
  "autoResumeLimitedThreads",
  "snoozePresets",
  "hiddenThreadTags",
  "hideTaggedThreads",
  "threadGroupsEnabled",
  "workflowsEnabled",
  "workflowSkippedRunsKept",
  "promptSuggestionsEnabled",
  "backgroundCompactionEnabled",
  "sidebarAutoSettleKeepPullRequests",
  "sidebarAutoSettleOnMerge",
  "backgroundActivity",
  "automaticGitFetchInterval",
  "providerHealthRefreshInterval",
  "backgroundActivityProfile",
  "defaultTheme",
  "defaultThemeSetAt",
  "defaultAppearance",
  "defaultAppearanceSetAt",
  "defaultSidebarRowLayout",
  "defaultSidebarRowLayoutSetAt",
  "defaultThreadEnvMode",
  "newWorktreesStartFromOrigin",
  "worktreeSubmodules",
  "ghqCloneLayout",
  "textGenerationModelSelection",
  "threadTitleInstructions",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "removeAgentCreditsOnMerge",
  "sourceControlWritingStyle",
  "sourceControlWriterModelSelection",
  "reviewGuidesEnabled",
  "reviewGuideModelSelection",
  "reviewGuideInstructions",
  "pullRequestMergeMethod",
  "offeredSourceControlProviders",
  "usageHistoryRetentionDays",
  "usagePriceOverrides",
  "usageModelAliases",
  "usageModelFilter",
] as const satisfies readonly (keyof ServerSettings)[];

// These follow the authenticated host, never another host's defaults.
const hostSettings = [
  "environmentName",
  "environmentIcon",
  "worktreesDirectory",
  "addProjectBaseDirectory",
  "defaultRuntimeMode",
  "trustTailnetDevices",
  "requireConnectDeviceApproval",
  "enablePreviewTunnel",
  "enableAgentBrowserAccess",
  "enableAgentDeviceAccess",
  "enableDeviceSupport",
  "guestSharingEnabled",
  "autoUpdateProviders",
  "mcpGatewayEnabled",
  "disabledAgentMcpServers",
  "disabledSkills",
] as const satisfies readonly (keyof ServerSettings)[];

const Accounts = Schema.Record(
  ProviderInstanceId,
  ProviderInstanceConfig.mapFields(
    Struct.pick(["driver", "displayName", "accentColor", "enabled", "usageAccess"]),
  ),
);
const encodeAccounts = Schema.encodeSync(Accounts);
const decodeAccounts = Schema.decodeUnknownEffect(Accounts);

const Connection = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String,
    token: Schema.String.check(Schema.isMinLength(32)),
  }),
);
const Response = Schema.Struct({
  version: Schema.Int,
  values: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
const keys = [...shared, ...hostSettings];
const hostKeys = new Set<string>(hostSettings);
const keyPath = (key: string) => (hostKeys.has(key) ? "host." : "shared.") + key;
const preferences = Struct.keys(ClientPreferences.fields);
const encode = Schema.encodeSync(ServerSettings.mapFields(Struct.pick(keys)));
const decode = Schema.decodeUnknownEffect(ServerSettings);

type Values = Record<string, unknown>;
function entries(settings: ServerSettings, locked: ReadonlySet<string>) {
  const values: Values = {};
  if (!locked.has("providerInstances"))
    values["host.accounts"] = encodeAccounts(settings.providerInstances);
  const encoded = encode(settings);
  for (const key of keys) {
    if (locked.has(key) || (key === "fleetKeybindings" && !settings.fleetKeybindings)) continue;
    if ((key === "favorites" || key === "providerModelPreferences") && encoded[key] === null)
      continue;
    const value = key === "idleCompaction" ? globalIdleCompaction(settings) : encoded[key];
    values[keyPath(key)] = value ?? null;
  }
  for (const key of preferences) {
    const value = settings.clientPreferences?.[key];
    if (value !== undefined) values["client." + key] = value;
  }
  return values;
}

const merge = Effect.fn("FleetSettings.merge")(function* (
  settings: ServerSettings,
  values: Values,
  locked: ReadonlySet<string>,
) {
  const fields: Values = {};
  const clientPreferences: Values = { ...settings.clientPreferences };
  for (const key of preferences) {
    if (Object.hasOwn(values, "client." + key)) clientPreferences[key] = values["client." + key];
  }
  for (const key of keys) {
    const path = keyPath(key);
    if (locked.has(key) || !Object.hasOwn(values, path)) continue;
    const value = values[path];
    if (value !== null || key !== "usageModelFilter") fields[key] = value;
  }
  const parsed = yield* decode({ ...fields, clientPreferences });
  const result = { ...settings, clientPreferences: parsed.clientPreferences ?? {} };
  for (const key of keys) {
    if (Object.hasOwn(fields, key)) Object.assign(result, { [key]: parsed[key] });
  }
  if (!locked.has("providerInstances") && Object.hasOwn(values, "host.accounts")) {
    const accounts = yield* decodeAccounts(values["host.accounts"]);
    const instances = { ...settings.providerInstances };
    for (const id of Struct.keys(accounts)) {
      const account = accounts[id];
      const local = instances[id];
      // Identity and login belong to the local driver. A stale record cannot recreate an account.
      if (!local || !account || local.driver !== account.driver) continue;
      instances[id] = {
        ...account,
        ...(local.config !== undefined && { config: local.config }),
        ...(local.environment !== undefined && { environment: local.environment }),
      };
    }
    result.providerInstances = instances;
  }
  if (values["shared.usageModelFilter"] === null && !locked.has("usageModelFilter")) {
    delete result.usageModelFilter;
  }
  return result;
});

export class FleetSettings extends Context.Service<
  FleetSettings,
  {
    readonly invalidate: () => void;
    readonly changed: Effect.Effect<boolean, ServerSettingsError>;
    readonly sync: (
      before: ServerSettings,
      after: ServerSettings,
      patch: ServerSettingsPatch,
      lockedPaths: readonly string[],
      pull: boolean,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;
  }
>()("t3/FleetSettings") {}

const make = Effect.gen(function* () {
  const { baseDir, devUrl } = yield* ServerConfig.ServerConfig;
  if (devUrl) return undefined;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const settingsPath = path.join(baseDir, "fleet.json");
  const failure = () => new ServerSettingsError({ settingsPath, operation: "fleet-sync" });
  if (!(yield* fs.exists(settingsPath).pipe(Effect.mapError(failure)))) return undefined;
  const config = yield* fs
    .readFileString(settingsPath)
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Connection)), Effect.mapError(failure));
  const url = URL.parse(config.url);
  if (
    !url ||
    url.username ||
    url.password ||
    url.origin !== config.url ||
    !(
      (url.protocol === "https:" && isTailnetHost(url.hostname)) ||
      (url.protocol === "http:" && isLocalLoopbackHost(url.hostname))
    )
  )
    return yield* failure();
  const client = yield* HttpClient.HttpClient;
  let version: number | undefined;
  const request = Effect.fn("FleetSettings.request")(function* (body: {
    readonly operation: "read" | "write" | "import";
    readonly version?: number;
    readonly values?: Values;
  }) {
    return yield* HttpClientRequest.post(config.url + "/v1/settings").pipe(
      HttpClientRequest.bearerToken(config.token),
      HttpClientRequest.bodyJson(body),
      Effect.flatMap(client.execute),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Response)),
      Effect.timeout("4 seconds"),
      Effect.mapError(failure),
    );
  });
  let pending: typeof Response.Type | undefined;
  // Idle checks do not take the settings write lock or re-read local credentials.
  const changed = Effect.gen(function* () {
    const checked = version;
    if (checked === undefined) return true;
    const response = yield* request({ operation: "read", version: checked });
    if (version !== checked || response.version === checked) return false;
    pending = response;
    return true;
  });
  const sync: FleetSettings["Service"]["sync"] = Effect.fn("FleetSettings.sync")(
    function* (before, after, patch, lockedPaths, pull) {
      const locked = new Set(lockedPaths.map((path) => path.split(".")[0]!));
      const previous = entries(before, locked);
      const all = entries(after, locked);
      const changes = Object.fromEntries(
        Object.entries(all).filter(([key, value]) => !Equal.equals(value, previous[key])),
      );
      const importing =
        Object.keys(patch).length === 1 &&
        (patch.importClientPreferences !== undefined ||
          patch.migrateModelPreferences !== undefined);
      if (!pull && !Object.keys(changes).length) return after;
      const response =
        pull && pending
          ? pending
          : yield* request(
              pull
                ? { operation: "import", values: all }
                : { operation: importing ? "import" : "write", values: changes },
            );
      pending = undefined;
      if (!response.values) return yield* failure();
      const result = yield* merge(after, response.values, locked).pipe(Effect.mapError(failure));
      version = response.version;
      return result;
    },
  );
  return FleetSettings.of({
    sync,
    changed,
    invalidate: () => {
      pending = undefined;
      version = undefined;
    },
  });
});

export const layer = Layer.unwrap(
  Effect.map(make, (service) => (service ? Layer.succeed(FleetSettings, service) : Layer.empty)),
);
