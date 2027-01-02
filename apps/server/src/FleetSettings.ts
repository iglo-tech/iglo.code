import { withForkServerDefaults } from "@t3tools/contracts/forkSettingsDefaults";
import {
  CLIENT_SETTING_SCOPES,
  hostSettingKeys,
  MEMORY_SETTING_SCOPES,
  PROVIDER_INSTANCE_SCOPES,
  SERVER_SETTING_SCOPES,
  sharedSettingKeys,
} from "@t3tools/contracts/settingScopes";
import {
  ClientPreferences,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  MemorySettings,
  ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
  globalIdleCompaction,
} from "@t3tools/contracts/settings";
import { ProviderInstanceConfig, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isLocalLoopbackHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import { mergeClientRecord } from "@t3tools/shared/serverSettings";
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

// The scope tables are an explicit allowlist, so credential and executable fields stay local.
const hostSettings = hostSettingKeys(SERVER_SETTING_SCOPES);
const keys = [...sharedSettingKeys(SERVER_SETTING_SCOPES), ...hostSettings];
const hostPreferences = new Set<string>(hostSettingKeys(CLIENT_SETTING_SCOPES));
const preferences = [
  ...sharedSettingKeys(CLIENT_SETTING_SCOPES),
  ...hostSettingKeys(CLIENT_SETTING_SCOPES),
];

const SharedMemory = MemorySettings.mapFields(
  Struct.pick(sharedSettingKeys(MEMORY_SETTING_SCOPES)),
);
const encodeMemory = Schema.encodeSync(SharedMemory);
const decodeMemory = Schema.decodeUnknownOption(SharedMemory);
const Account = ProviderInstanceConfig.mapFields(
  Struct.pick(hostSettingKeys(PROVIDER_INSTANCE_SCOPES)),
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
const hostKeys = new Set<string>(hostSettings);
const keyPath = (key: string) => (hostKeys.has(key) ? "host." : "shared.") + key;
const preferencePath = (key: (typeof preferences)[number]) =>
  (hostPreferences.has(key) ? "host." : "client.") + key;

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
const Replaced = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeReplaced = Schema.decodeUnknownEffect(Replaced);
const encodeReplaced = Schema.encodeEffect(Replaced);
function entries(settings: ServerSettings, locked: ReadonlySet<string>) {
  const values: Values = {};
  if (!locked.has("providerInstances"))
    values["host.accounts"] = encodeAccounts(settings.providerInstances);
  if (!locked.has("memory")) values["shared.memory"] = encodeMemory(settings.memory);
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

const defaults = entries(
  {
    ...withForkServerDefaults(DEFAULT_SERVER_SETTINGS),
    clientPreferences: DEFAULT_CLIENT_SETTINGS,
  },
  new Set(),
);
// A host that never chose a value has nothing to import, so it cannot claim a key with a default.
const chosen = (values: Values): Values =>
  Object.fromEntries(
    Object.entries(values).filter(([key, value]) => !Equal.equals(value, defaults[key])),
  );

const RECORDS = ["client.expandedSections", "client.dismissedNotices"];
const entriesOf = (value: unknown): Values =>
  typeof value === "object" && value !== null ? { ...value } : {};
const changedEntries = (before: unknown, after: unknown): Values => {
  const old = entriesOf(before);
  return Object.fromEntries(
    Object.entries(entriesOf(after)).filter(([id, value]) => old[id] !== value),
  );
};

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
      // `entries` sends null for an optional setting that is not set.
      if (values[keyPath(key)] === null && ServerSettings.fields[key].ast.context?.isOptional)
        Reflect.deleteProperty(result, key);
      else read(result, key, keyPath(key), ServerSettings.fields[key]);
    }
  }
  if (!locked.has("memory") && Object.hasOwn(values, "shared.memory")) {
    const memory = decodeMemory(values["shared.memory"]);
    if (Option.isSome(memory)) result.memory = { ...settings.memory, ...memory.value };
    else skipped.push("shared.memory");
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

export const readFleetConnection = Effect.fn("readFleetConnection")(function* (baseDir: string) {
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

export const loadFleetConnection = Effect.gen(function* () {
  const { baseDir, devUrl } = yield* ServerConfig.ServerConfig;
  return devUrl ? undefined : yield* readFleetConnection(baseDir);
});
const make = Effect.gen(function* () {
  const connection = yield* loadFleetConnection;
  if (!connection) return undefined;
  const { config, failure } = connection;
  const client = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;
  const { settingsPath } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const replacedPath = path.join(path.dirname(settingsPath), "fleet-replaced-settings.json");
  let version: number | undefined;
  let compared = false;
  // The first host to import a key wins. Another host's own value for it is kept in a file, once.
  const keepReplaced = Effect.fn("FleetSettings.keepReplaced")(function* (
    own: Values,
    fleet: Values,
  ) {
    const replaced = Object.entries(own).filter(
      ([key, value]) =>
        !key.startsWith("host.") && Object.hasOwn(fleet, key) && !Equal.equals(fleet[key], value),
    );
    if (!replaced.length) return;
    const kept = (yield* fs.exists(replacedPath))
      ? yield* fs.readFileString(replacedPath).pipe(
          Effect.flatMap(decodeReplaced),
          Effect.orElseSucceed((): Values => ({})),
        )
      : {};
    const added = replaced.filter(([key]) => !Object.hasOwn(kept, key));
    if (!added.length) return;
    yield* fs.writeFileString(
      replacedPath,
      yield* encodeReplaced({ ...Object.fromEntries(added), ...kept }),
      { mode: 0o600 },
    );
    yield* Effect.logWarning(
      "Fleet settings replaced values of this host; they are kept in a file",
      {
        keys: added.map(([key]) => key),
        path: replacedPath,
      },
    );
  });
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
          yield* request({ operation: "import", values: chosen(previous) });
        }
        // Folds and notices change one entry at a time, next to those another host just saved.
        const records = RECORDS.filter((key) => !pull && !importing && Object.hasOwn(changes, key));
        if (records.length) {
          const { values: latest = {} } = yield* request({ operation: "read" });
          for (const key of records)
            changes[key] = mergeClientRecord(
              { ...entriesOf(previous[key]), ...entriesOf(latest[key]) },
              changedEntries(previous[key], all[key]),
            );
        }
        let response =
          pull && pending
            ? pending
            : yield* request(
                pull
                  ? { operation: "import", values: chosen(all) }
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
      if (!compared) {
        const own = Object.entries(chosen(pull ? all : previous)).filter(
          ([key]) => pull || !Object.hasOwn(changes, key),
        );
        yield* keepReplaced(Object.fromEntries(own), response.values).pipe(
          Effect.mapError(failure),
        );
        compared = true;
      }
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
