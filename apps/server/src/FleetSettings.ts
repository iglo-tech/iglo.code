import {
  ClientPreferences,
  ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
  globalIdleCompaction,
} from "@t3tools/contracts/settings";
import { ProviderInstanceConfig, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isLocalLoopbackHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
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
  "usageLimitResetGraceMinutes",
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
  "threadCompactionModelSelection",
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
  "disabledAgentMcpServers",
  "disabledSkills",
] as const satisfies readonly (keyof ServerSettings)[];

const Account = ProviderInstanceConfig.mapFields(
  Struct.pick(["driver", "displayName", "accentColor", "enabled", "usageAccess"]),
);
const Accounts = Schema.Record(ProviderInstanceId, Account);
const encodeAccounts = Schema.encodeSync(Accounts);
const decodeAccount = Schema.decodeUnknownOption(Account);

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
const preferences = [
  "advancedTypography",
  "resizeImageAttachments",
  "themePreference",
  "notificationMode",
  "inAppNotificationsEnabled",
  "diffColorScheme",
  "chatWidth",
  "htmlPreviewWidth",
  "usageLimitsShowUsed",
  "effortDisplay",
  "loadBalancingEnabled",
  "loadBalancingWeights",
  "projectDefaultEnvironments",
  "appearanceContrast",
  "panelAnimationDurationMs",
  "browserDefaultViewport",
  "browserDefaultZoomFactor",
  "browserDefaultAppearance",
  "browserRecordingFrameRate",
  "browserRecordingShowKeyPresses",
  "browserRecordingShowMousePresses",
  "browserLinkTarget",
  "browserSearchEngine",
  "browserCustomSearchUrl",
  "browserAutoShowFloatingPreview",
  "browserProfiles",
  "browserDefaultProfileId",
  "confirmQuit",
  "confirmThreadArchive",
  "confirmTerminalClose",
  "confirmThreadDelete",
  "confirmThreadUnpin",
  "diffFilesCollapsed",
  "diffIgnoreWhitespace",
  "diffLayout",
  "environmentIdentificationMode",
  "glassOpacity",
  "fontSizeInterface",
  "fontSizePrompt",
  "fontSizeCode",
  "fontSizeTerminal",
  "fontFamilyCode",
  "fontFamilyComposer",
  "fontFamilySans",
  "fontFamilyTerminal",
  "fontSmoothing",
  "historySwipeNavigation",
  "onboardingCompletedAt",
  "githubStarPromptDismissed",
  "labsWarningAccepted",
  "persistComposerContextStrip",
  "sharedPanelWidth",
  "favorites",
  "providerModelPreferences",
  "pullRequestMergeMethodOverrides",
  "pullRequestLinksOpenInApp",
  "composerRichTextEnabled",
  "sendShortcut",
  "followUpBehavior",
  "sideThreadOpenTarget",
  "proactivePanelsEnabled",
  "showSkillsInSlashMenu",
  "boringSidebarEnabled",
  "boringSidebarMultilineRows",
  "threadPopoutWindowsEnabled",
  "toolCallVisibility",
  "openThreadsAtLastUserMessage",
  "screenReaderAnnouncements",
  "screenReaderWindowTitle",
  "threadDetailsUsageEnabled",
  "threadDetailsItems",
  "threadDetailsOrder",
  "sidebarRowLayout",
  "sidebarRowLayoutSetAt",
  "sidebarWorkingShelfEnabled",
  "sidebarProjectGroupingMode",
  "sidebarProjectGroupingOverrides",
  "sidebarProjectSortOrder",
  "sidebarProjectAutoSettleAfterDays",
  "sidebarProjectSettlements",
  "sidebarThreadSortOrder",
  "timestampFormat",
  "voiceMicrophone",
  "voiceMicrophones",
  "voiceAudioChoice",
  "voiceRawAudio",
  "voiceCleanupGrant",
  "voiceShortcutMode",
  "readAloud",
  "speechLanguage",
  "speechTranslateToEnglish",
  "speechCustomWords",
  "speechSilenceFiltering",
  "speechStreaming",
  "speechRemoveFillerWords",
  "speechPostProcessingPrompt",
  "speechCorrectionWord",
  "language",
  "snapShotEnabled",
  "snapShotIncludeAccessibility",
  "snapShotShortcut",
  "snapShotPlaySound",
  "snapShotSound",
  "snapShotFlash",
  "snapShotAnimations",
  "wordWrap",
  "broadcastMode",
  "mathRenderingEnabled",
] as const satisfies readonly (keyof typeof ClientPreferences.fields)[];
const preferencePath = (key: (typeof preferences)[number]) =>
  key === "voiceMicrophone" || key === "voiceMicrophones" ? "host." + key : "client." + key;

const encode = Schema.encodeSync(ServerSettings.mapFields(Struct.pick(keys)));
// A disconnected host must still be able to revoke access. A stale snapshot cannot reopen it.
const restrictions = new Map<string, boolean>([
  ["host.trustTailnetDevices", false],
  ["host.requireConnectDeviceApproval", true],
  ["host.enablePreviewTunnel", false],
  ["host.enableAgentBrowserAccess", false],
  ["host.enableAgentDeviceAccess", false],
  ["host.enableDeviceSupport", false],
  ["host.guestSharingEnabled", false],
]);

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
    if (value !== undefined) values[preferencePath(key)] = value;
  }
  return values;
}

const merge = Effect.fn("FleetSettings.merge")(function* (
  settings: ServerSettings,
  values: Values,
  locked: ReadonlySet<string>,
) {
  const result = { ...settings, clientPreferences: { ...settings.clientPreferences } };
  const skipped: string[] = [];
  // A rolling upgrade can introduce an enum value that this host cannot read yet.
  function read(target: object, key: string, path: string, schema: Schema.Decoder<unknown>) {
    if (!Object.hasOwn(values, path)) return;
    const parsed = Schema.decodeUnknownOption(schema)(values[path]);
    if (Option.isSome(parsed)) Object.assign(target, { [key]: parsed.value });
    else skipped.push(path);
  }
  for (const key of preferences) {
    read(result.clientPreferences, key, preferencePath(key), ClientPreferences.fields[key]);
  }
  for (const key of keys) {
    if (!locked.has(key)) {
      const strict = restrictions.get(keyPath(key));
      if (strict !== undefined && settings[key] === strict) continue;
      if (key === "usageModelFilter" && values[keyPath(key)] === null)
        delete result.usageModelFilter;
      else read(result, key, keyPath(key), ServerSettings.fields[key]);
    }
  }
  const accounts = values["host.accounts"];
  if (!locked.has("providerInstances") && typeof accounts === "object" && accounts !== null) {
    const instances = { ...settings.providerInstances };
    for (const id of Struct.keys(instances)) {
      if (!Object.hasOwn(accounts, id)) continue;
      const decoded = decodeAccount(Reflect.get(accounts, id));
      if (Option.isNone(decoded)) {
        skipped.push("host.accounts");
        continue;
      }
      const account = decoded.value;
      const local = instances[id];
      // Identity and login belong to the local driver. A stale record cannot recreate an account.
      if (!local || local.driver !== account.driver) continue;
      instances[id] = {
        ...account,
        ...(local.config !== undefined && { config: local.config }),
        ...(local.environment !== undefined && { environment: local.environment }),
      };
    }
    result.providerInstances = instances;
  }
  if (skipped.length)
    yield* Effect.logWarning("Ignoring incompatible fleet settings", { keys: skipped });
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

export const loadFleetConnection = Effect.gen(function* () {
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
  return { config, failure };
});
const make = Effect.gen(function* () {
  const connection = yield* loadFleetConnection;
  if (!connection) return undefined;
  const { config, failure } = connection;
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
      const revocation =
        !pull &&
        Object.entries(changes).every(
          ([key, value]) => restrictions.has(key) && restrictions.get(key) === value,
        );
      const exchange = Effect.gen(function* () {
        if (!pull && version === undefined) {
          yield* request({ operation: "import", values: previous });
        }
        let response =
          pull && pending
            ? pending
            : yield* request(
                pull
                  ? { operation: "import", values: all }
                  : { operation: importing ? "import" : "write", values: changes },
              );
        if (response.values) {
          const remote = response.values;
          const revoked = Object.fromEntries(
            [...restrictions].filter(
              ([key, value]) =>
                all[key] === value && Object.hasOwn(remote, key) && remote[key] !== value,
            ),
          );
          if (Object.keys(revoked).length)
            response = yield* request({ operation: "write", values: revoked });
        }
        return response;
      });
      const response = yield* revocation
        ? exchange.pipe(Effect.orElseSucceed(() => undefined))
        : exchange;
      pending = undefined;
      if (!response) {
        version = undefined;
        return after;
      }
      if (!response.values) return yield* failure();
      const result = yield* merge(after, response.values, locked);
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
