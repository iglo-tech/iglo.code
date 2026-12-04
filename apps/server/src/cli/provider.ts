import {
  ProviderMcpFleetResult,
  ProviderMcpInstallResult,
  ProviderMcpSignInResult,
  ProviderMcpStatusResult,
  type ProviderInstallState,
  type ProviderMcpSummary,
} from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";

import { projectLocationFlags } from "./config.ts";
import {
  jsonFlag,
  printJson,
  reportThreadErrors,
  type ThreadTools,
  ThreadToolFailedError,
  ThreadUsageError,
  withThreadTools,
} from "./thread.ts";

const CLIENT_LABEL = "iglo.code provider cli";

const providerArgument = Argument.String("provider").pipe(
  Argument.withDescription("Provider instance id, as `iglo.code provider list` prints it."),
);
const environmentFlag = Flag.String("environment").pipe(
  Flag.withDescription("A linked environment's id, to act there instead of on this server."),
  Flag.optional,
);
const sharedFlags = { ...projectLocationFlags, environment: environmentFlag, json: jsonFlag };

type SharedFlags = {
  readonly baseDir: Option.Option<string>;
  readonly environment: Option.Option<string>;
  readonly json: boolean;
};

const withProviderTools = <A, E, R>(
  flags: SharedFlags,
  run: (tools: ThreadTools, target: { readonly environmentId?: string }) => Effect.Effect<A, E, R>,
) =>
  withThreadTools(
    { baseDir: flags.baseDir, json: flags.json, clientLabel: CLIENT_LABEL },
    (tools) =>
      run(
        tools,
        Option.match(flags.environment, {
          onNone: () => ({}),
          onSome: (environmentId) => ({ environmentId: environmentId.trim() }),
        }),
      ),
  ).pipe(reportThreadErrors);

const authLabel = (provider: ProviderMcpSummary) =>
  provider.auth.status === "authenticated"
    ? `signed in${provider.auth.email ? ` as ${provider.auth.email}` : provider.auth.label ? ` (${provider.auth.label})` : ""}`
    : provider.auth.status === "unauthenticated"
      ? "signed out"
      : "sign-in unchecked";

const printProvider = Effect.fn("cli.provider.print")(function* (provider: ProviderMcpSummary) {
  const version = provider.version === null ? "" : ` ${provider.version}`;
  const update =
    provider.latestVersion !== undefined && provider.latestVersion !== provider.version
      ? `  (latest ${provider.latestVersion})`
      : "";
  yield* Console.log(
    [
      provider.instanceId,
      provider.driver,
      provider.enabled ? provider.status : "disabled",
      provider.installed ? `installed${version}${update}` : "not installed",
      authLabel(provider),
    ].join("  "),
  );
  if (provider.message !== undefined) yield* Console.log(`  ${provider.message}`);
  if (provider.next !== undefined) yield* Console.log(`  next: ${provider.next}`);
});

const installProgress = (install: ProviderInstallState) => {
  const bytes =
    install.totalBytes === null || install.totalBytes === 0
      ? ""
      : ` ${Math.floor((install.downloadedBytes / install.totalBytes) * 100)}%`;
  return `${install.phase}${bytes}${install.message === null ? "" : `: ${install.message}`}`;
};

const providerStatusCommand = (name: "status" | "check") =>
  Command.make(name, { ...sharedFlags, provider: providerArgument }).pipe(
    Command.withDescription(
      name === "status"
        ? "Show one provider's install, version, and sign-in state."
        : "Check a provider again, including its account, and show the result.",
    ),
    Command.withHandler((flags) =>
      withProviderTools(flags, (tools, target) =>
        Effect.gen(function* () {
          const result = yield* tools.call(
            "iglo-code_provider_status",
            {
              ...target,
              instanceId: flags.provider,
              ...(name === "check" ? { recheck: true } : {}),
            },
            ProviderMcpStatusResult,
          );
          if (flags.json) return yield* printJson(result);
          for (const provider of result.providers) yield* printProvider(provider);
          if (result.install !== undefined) {
            const { installedVersion, version, source } = result.install;
            yield* Console.log(
              `  runtime: ${installedVersion ?? "none"}${source ? ` (${source})` : ""}${version !== null && version !== installedVersion ? `, ${version} available` : ""}`,
            );
          }
        }),
      ),
    ),
  );

const providerListCommand = Command.make("list", sharedFlags).pipe(
  Command.withDescription("List provider instances with their install and sign-in state."),
  Command.withHandler((flags) =>
    withProviderTools(flags, (tools, target) =>
      Effect.gen(function* () {
        const result = yield* tools.call(
          "iglo-code_provider_status",
          target,
          ProviderMcpStatusResult,
        );
        if (flags.json) return yield* printJson(result);
        for (const provider of result.providers) yield* printProvider(provider);
      }),
    ),
  ),
);

const providerInstallCommand = (action: "install" | "update" | "remove" | "enable" | "disable") =>
  Command.make(action, { ...sharedFlags, provider: providerArgument }).pipe(
    Command.withDescription(
      {
        install: "Install a provider's managed runtime and wait until it finishes.",
        update: "Update a provider's runtime or CLI to its latest version.",
        remove: "Remove a provider's managed runtime. Its sign-in stays.",
        enable: "Enable a provider.",
        disable: "Disable a provider.",
      }[action],
    ),
    Command.withHandler((flags) =>
      withProviderTools(flags, (tools, target) =>
        Effect.gen(function* () {
          const call = (operationId?: string) =>
            tools.call(
              "iglo-code_provider_install",
              {
                ...target,
                instanceId: flags.provider,
                action,
                ...(operationId === undefined ? {} : { operationId }),
              },
              ProviderMcpInstallResult,
            );
          let result = yield* call();
          // Each call waits a while; waiting by operation id never starts a second install.
          while (!result.done) {
            if (!flags.json && result.install !== undefined) {
              yield* Console.error(installProgress(result.install));
            }
            result = yield* call(result.install?.operationId ?? undefined);
          }
          if (flags.json) yield* printJson(result);
          if (result.install?.phase === "failed" || result.install?.phase === "cancelled") {
            return yield* new ThreadToolFailedError({
              tool: "iglo-code_provider_install",
              detail: result.message ?? `The ${action} ${result.install.phase}.`,
            });
          }
          if (flags.json) return;
          if (result.message !== undefined) yield* Console.log(result.message);
          if (result.provider !== undefined) yield* printProvider(result.provider);
        }),
      ),
    ),
  );

const readLine = Stdio.Stdio.pipe(
  Effect.flatMap((stdio) =>
    stdio.stdin.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead),
  ),
  Effect.map(Option.getOrElse(() => "")),
  Effect.map((line) => line.trim()),
);

const providerLoginCommand = Command.make("login", {
  ...sharedFlags,
  provider: providerArgument,
  method: Flag.String("method").pipe(
    Flag.withDescription(
      "Sign-in method id. Without it the provider's default is used; a provider with a terminal sign-in asks for one and names the ids.",
    ),
    Flag.optional,
  ),
  paste: Flag.Boolean("paste").pipe(
    Flag.withDescription(
      "After opening the link, paste the address the sign-in page redirected to. For a server on another machine, whose redirect does not load in your browser.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Start a provider sign-in, print the link (and code) to open, and wait until it finishes.",
  ),
  Command.withHandler((flags) =>
    withProviderTools(flags, (tools, target) =>
      Effect.gen(function* () {
        const base = { ...target, instanceId: flags.provider };
        const call = (args: Readonly<Record<string, unknown>>) =>
          tools.call("iglo-code_provider_sign_in", { ...base, ...args }, ProviderMcpSignInResult);
        // A flow left behind would block every other client's sign-in until it expires.
        let finished = false;
        yield* Effect.addFinalizer(() =>
          finished ? Effect.void : call({ action: "cancel" }).pipe(Effect.ignore),
        );
        let result = yield* call({
          action: "start",
          ...Option.match(flags.method, {
            onNone: () => ({}),
            onSome: (methodId) => ({ methodId }),
          }),
        });
        let shown: string | undefined;
        while (
          result.phase === "starting" ||
          result.phase === "waiting" ||
          result.phase === "verifying"
        ) {
          const step = `${result.url ?? ""}|${result.userCode ?? ""}|${result.needs ?? ""}`;
          if (step !== shown) {
            shown = step;
            if (flags.json) yield* printJson(result);
            else {
              if (result.url !== undefined) yield* Console.log(`Open: ${result.url}`);
              if (result.userCode !== undefined) yield* Console.log(`Code: ${result.userCode}`);
              if (result.codeLabel !== undefined && result.needs === "code") {
                yield* Console.log(`Paste here: ${result.codeLabel}`);
              }
              if (result.message !== null) yield* Console.log(result.message);
            }
          }
          if (result.needs === "settings") {
            return yield* new ThreadUsageError({
              detail:
                "This sign-in needs a step only Settings → Providers in iglo.code can show. Finish it there.",
            });
          }
          if (
            result.needs === "code" ||
            (result.needs === "open_url" && flags.paste && result.acceptsCallback === true)
          ) {
            yield* Console.log(
              result.needs === "code" ? "Paste the code:" : "Paste the redirect address:",
            );
            const line = yield* readLine;
            if (line.length === 0) {
              return yield* new ThreadUsageError({ detail: "Nothing was pasted." });
            }
            result = yield* call(
              result.needs === "code"
                ? { action: "status", code: line }
                : { action: "status", callbackUrl: line },
            );
            continue;
          }
          result = yield* call({ action: "status" });
        }
        finished = result.phase === "succeeded";
        if (flags.json) yield* printJson(result);
        if (result.phase !== "succeeded") {
          return yield* new ThreadToolFailedError({
            tool: "iglo-code_provider_sign_in",
            detail: result.message ?? `Sign-in ${result.phase}.`,
          });
        }
        if (flags.json) return;
        yield* Console.log(result.message ?? "Signed in.");
        if (result.provider !== undefined) yield* printProvider(result.provider);
      }).pipe(Effect.scoped),
    ),
  ),
);

const providerLogoutCommand = Command.make("logout", {
  ...sharedFlags,
  provider: providerArgument,
}).pipe(
  Command.withDescription("Sign a provider out. Its running threads stop."),
  Command.withHandler((flags) =>
    withProviderTools(flags, (tools, target) =>
      Effect.gen(function* () {
        const result = yield* tools.call(
          "iglo-code_provider_sign_in",
          { ...target, instanceId: flags.provider, action: "sign_out" },
          ProviderMcpSignInResult,
        );
        if (flags.json) return yield* printJson(result);
        yield* Console.log(result.message ?? "Signed out.");
        if (result.provider !== undefined) yield* printProvider(result.provider);
      }),
    ),
  ),
);

const providerFleetCommand = Command.make("fleet", {
  ...projectLocationFlags,
  json: jsonFlag,
  recheck: Flag.Boolean("recheck").pipe(
    Flag.withDescription("Check every environment's providers again first."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Show every provider on this server and its linked environments: installed, version, sign-in, and provider sync.",
  ),
  Command.withHandler((flags) =>
    withProviderTools({ ...flags, environment: Option.none() }, (tools) =>
      Effect.gen(function* () {
        const result = yield* tools.call(
          "iglo-code_provider_fleet",
          flags.recheck ? { recheck: true } : {},
          ProviderMcpFleetResult,
        );
        if (flags.json) return yield* printJson(result);
        for (const environment of result.environments) {
          const sync =
            environment.sync === undefined
              ? "provider sync unsupported"
              : !environment.sync.enabled
                ? "provider sync off"
                : environment.followed === false
                  ? "provider sync on, not followed here (it holds no full-access link to this machine)"
                  : "provider sync on";
          yield* Console.log(
            `${environment.label} (${environment.environmentId})  ${environment.error === undefined ? sync : `unreachable: ${environment.error}`}`,
          );
          for (const provider of environment.providers) {
            yield* Console.log(
              `  ${[
                provider.instanceId,
                provider.installed
                  ? `installed${provider.version === null ? "" : ` ${provider.version}`}`
                  : "not installed",
                authLabel(provider),
              ].join("  ")}`,
            );
          }
          for (const outcome of environment.sync?.outcomes ?? []) {
            if (outcome.result === "unchanged") continue;
            const origin = environment.sync?.records.find(
              (entry) => entry.driver === outcome.driver,
            )?.origin;
            yield* Console.log(
              `  sync ${outcome.driver}: ${outcome.result} (${outcome.changedAt}${origin === undefined ? "" : `, from ${origin}`})${outcome.detail === undefined ? "" : `: ${outcome.detail}`}`,
            );
          }
        }
      }),
    ),
  ),
);

const SyncPreferences = Schema.Struct({
  providerFleetSync: Schema.Boolean,
  providerFleetSyncLocalOnly: Schema.Array(Schema.String),
});

const providerSyncCommand = Command.make("sync", {
  ...sharedFlags,
  set: Argument.Literals("state", ["on", "off"]).pipe(
    Argument.withDescription("Turn provider sync on or off here."),
    Argument.optional,
  ),
  localOnly: Flag.String("local-only").pipe(
    Flag.withDescription(
      "Comma-separated providers this environment keeps to itself (antigravity, codex); empty for none.",
    ),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Show or change whether this environment follows linked environments' managed provider installs and removals. Sign-ins never sync.",
  ),
  Command.withHandler((flags) =>
    withProviderTools(flags, (tools, target) =>
      Effect.gen(function* () {
        const patch = {
          ...Option.match(flags.set, {
            onNone: () => ({}),
            onSome: (state) => ({ providerFleetSync: state === "on" }),
          }),
          ...Option.match(flags.localOnly, {
            onNone: () => ({}),
            onSome: (list) => ({
              providerFleetSyncLocalOnly: list
                .split(",")
                .map((entry) => entry.trim())
                .filter((entry) => entry.length > 0),
            }),
          }),
        };
        const result = yield* Object.keys(patch).length === 0
          ? tools
              .call(
                "iglo-code_environment_read",
                target,
                Schema.Struct({ preferences: SyncPreferences }),
              )
              .pipe(Effect.map((read) => read.preferences))
          : tools.call(
              "iglo-code_environment_preferences_update",
              { ...target, ...patch },
              SyncPreferences,
            );
        if (flags.json) return yield* printJson(result);
        yield* Console.log(`Provider sync: ${result.providerFleetSync ? "on" : "off"}`);
        yield* Console.log(
          `Kept local: ${result.providerFleetSyncLocalOnly.length === 0 ? "none" : result.providerFleetSyncLocalOnly.join(", ")}`,
        );
      }),
    ),
  ),
);

export const providerCommand = Command.make("provider").pipe(
  Command.withDescription(
    "Inspect, install, update, remove, enable, and sign in providers on the running server or a linked environment, and see them across linked environments.",
  ),
  Command.withSubcommands([
    providerListCommand,
    providerStatusCommand("status"),
    providerStatusCommand("check"),
    providerInstallCommand("install"),
    providerInstallCommand("update"),
    providerInstallCommand("remove"),
    providerInstallCommand("enable"),
    providerInstallCommand("disable"),
    providerLoginCommand,
    providerLogoutCommand,
    providerFleetCommand,
    providerSyncCommand,
  ]),
);
