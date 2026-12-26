import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { resolveProviderInstanceEnabled } from "@t3tools/contracts/settings";
import type {
  ProviderAuthState,
  ProviderInstallState,
  ProviderSetupError,
} from "@t3tools/contracts/providerSetup";
import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ProviderMcpSignInResult, ProviderMcpSummary } from "@t3tools/contracts/providerMcp";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isVendorCliInstallDriver,
  vendorCliInstallCommand,
} from "@t3tools/shared/vendorCliInstall";

import * as ServerSettings from "../../../serverSettings.ts";
import { deriveProviderInstanceConfigMap } from "../../../provider/ProviderInstanceRegistryHydration.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as ProviderAuthService from "../../../provider/ProviderAuthService.ts";
import * as ProviderInstallation from "../../../provider/providerInstallation.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProviderMaintenanceRunner from "../../../provider/providerMaintenanceRunner.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { fencingLinkOrigin } from "../../linkOrigin.ts";
import { readCaller } from "../../threadAccess.ts";
import { ProviderToolkit } from "./tools.ts";

const DEFAULT_WAIT_MS = 30_000;
const RECONCILE_WAIT_MS = 10_000;
const PEER_TIMEOUT = "20 seconds";
const MAX_WAIT_MS = 45_000;
const waitMs = (timeoutMs: number | undefined) =>
  Math.min(MAX_WAIT_MS, timeoutMs ?? DEFAULT_WAIT_MS);

const INSTALL_SETTLED = new Set<ProviderInstallState["phase"]>([
  "idle",
  "succeeded",
  "failed",
  "cancelled",
]);
const SIGN_IN_ACTIVE = new Set<ProviderAuthState["phase"]>(["starting", "waiting", "verifying"]);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const setupFailure = (error: ProviderSetupError) => invalid(error.detail);

/** The vendor's own install command for this driver on this machine, if it publishes one. */
const installCommandFor = (driver: string): string | undefined => {
  if (!isVendorCliInstallDriver(driver)) return undefined;
  const platform = HostProcess.Platform.defaultValue();
  return (
    vendorCliInstallCommand(
      driver,
      platform === "win32" ? "windows" : platform === "darwin" ? "darwin" : "linux",
    ) ?? undefined
  );
};

const nextStep = (provider: ServerProvider): string | undefined => {
  const docs = provider.setup?.documentationUrl;
  // An unavailable instance reads as disabled; its message says why, and enabling will not help.
  if (provider.availability === "unavailable") return undefined;
  if (!provider.enabled) return "Disabled: provider_install with action enable.";
  if (!provider.installed) {
    const command = installCommandFor(provider.driver);
    return provider.setup?.canInstall && command !== undefined
      ? `Not installed: provider_install with action install runs \`${command}\` on that machine.`
      : `Not installed. Install its CLI on that machine${command === undefined ? (docs === undefined ? "" : ` (${docs})`) : ` with \`${command}\``}, then provider_status with recheck.`;
  }
  if (provider.auth.status === "unauthenticated") {
    return provider.setup?.canAuthenticate
      ? "Signed out: provider_sign_in with action start."
      : "Signed out. Sign in with the provider's own CLI on that machine, or add a key in Settings → Providers.";
  }
  if (provider.status === "ready") return undefined;
  if (provider.auth.status === "unknown") return "Not checked yet: provider_status with recheck.";
  return undefined;
};

const summarize = (provider: ServerProvider): ProviderMcpSummary => {
  const next = nextStep(provider);
  const latestVersion = provider.versionAdvisory?.latestVersion ?? undefined;
  const executablePath = provider.installed ? provider.versionAdvisory?.executablePath : undefined;
  const installCommand = provider.installed ? undefined : installCommandFor(provider.driver);
  return {
    instanceId: provider.instanceId,
    driver: provider.driver,
    ...(provider.displayName === undefined ? {} : { displayName: provider.displayName }),
    enabled: provider.enabled,
    installed: provider.installed,
    version: provider.installedVersion ?? provider.version,
    status: provider.status,
    auth: {
      status: provider.auth.status,
      ...(provider.auth.label === undefined ? {} : { label: provider.auth.label }),
      ...(provider.auth.email === undefined ? {} : { email: provider.auth.email }),
    },
    ...(provider.message === undefined ? {} : { message: provider.message }),
    ...(executablePath === undefined ? {} : { executablePath }),
    ...(installCommand === undefined ? {} : { installCommand }),
    canInstall: provider.setup?.canInstall ?? false,
    canSignIn: provider.setup?.canAuthenticate ?? false,
    ...(latestVersion === undefined ? {} : { latestVersion }),
    canUpdate: provider.versionAdvisory?.canUpdate ?? false,
    ...(next === undefined ? {} : { next }),
  };
};

const findProvider = Effect.fn("ProviderMcp.findProvider")(function* (
  instanceId: ProviderInstanceId,
  providers?: ReadonlyArray<ServerProvider>,
) {
  const list = providers ?? (yield* (yield* ProviderRegistry.ProviderRegistry).getProviders);
  const provider = list.find((candidate) => candidate.instanceId === instanceId);
  if (provider === undefined) {
    return yield* invalid(
      `No provider instance ${instanceId} here. provider_status lists them, with the same environmentId.`,
    );
  }
  return provider;
});

/** Probes again and, when it can run, reloads models, which is what checks a runtime's account. */
const recheckInstance = Effect.fn("ProviderMcp.recheckInstance")(function* (
  instanceId: ProviderInstanceId,
) {
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providers = yield* registry.refreshInstance(instanceId);
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  const instance = yield* instances.getInstance(instanceId);
  if (provider?.enabled !== true || !provider.installed || instance?.refreshModels === undefined) {
    return providers;
  }
  yield* instance.refreshModels().pipe(Effect.ignore({ log: true }));
  return yield* registry.refreshInstance(instanceId);
});

const currentInstall = (instanceId: ProviderInstanceId) =>
  Effect.flatMap(ProviderInstallation.ProviderInstallation, (installation) =>
    installation.subscribe({ instanceId }).pipe(Stream.runHead),
  );

const awaitInstall = Effect.fn("ProviderMcp.awaitInstall")(function* (
  started: ProviderInstallState,
  instanceId: ProviderInstanceId,
  timeoutMs: number,
) {
  if (started.operationId === null || INSTALL_SETTLED.has(started.phase)) return started;
  const installation = yield* ProviderInstallation.ProviderInstallation;
  let latest = started;
  yield* installation.subscribe({ instanceId }).pipe(
    Stream.tap((state) =>
      Effect.sync(() => {
        if (state.operationId === started.operationId) latest = state;
      }),
    ),
    Stream.takeUntil(
      (state) => state.operationId !== started.operationId || INSTALL_SETTLED.has(state.phase),
    ),
    Stream.runDrain,
    Effect.timeoutOption(timeoutMs),
  );
  return latest;
});

const installResult = Effect.fn("ProviderMcp.installResult")(function* (
  instanceId: ProviderInstanceId,
  install: ProviderInstallState,
) {
  const done = INSTALL_SETTLED.has(install.phase);
  // The installation service refreshes models itself after an install; a probe is enough here.
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const provider = done
    ? yield* findProvider(instanceId, yield* registry.refreshInstance(instanceId)).pipe(
        Effect.option,
      )
    : Option.none();
  return {
    done,
    install,
    ...(Option.isSome(provider) ? { provider: summarize(provider.value) } : {}),
    ...(install.message === null ? {} : { message: install.message }),
  };
});

/**
 * A re-sign-in link can carry the saved ID token and e-mail as hints (Codex ChatGPT). They only
 * prefill the account, and an agent's transcript and other environments must not hold them.
 */
const withoutAccountHints = (url: string) => {
  try {
    const parsed = new URL(url);
    if (!parsed.searchParams.has("id_token_hint") && !parsed.searchParams.has("login_hint")) {
      return url;
    }
    parsed.searchParams.delete("id_token_hint");
    parsed.searchParams.delete("login_hint");
    return parsed.toString();
  } catch {
    return url;
  }
};

/** Each thread or client signs in as its own owner, as each browser session does. */
const signInOwner = (scope: McpInvocationContext.McpInvocationScope) =>
  scope.thread !== undefined
    ? `mcp:thread:${scope.thread.threadId}`
    : scope.client !== undefined
      ? `mcp:client:${scope.client.sessionId}`
      : `mcp:${scope.requestNamespace}`;

const signInView = (state: ProviderAuthState): Omit<ProviderMcpSignInResult, "provider"> => {
  const interaction = state.interaction ?? null;
  const base = {
    phase: state.phase,
    flowId: state.flowId,
    message: state.message,
    ...(state.methods === undefined ? {} : { methods: state.methods }),
  };
  if (interaction === null) {
    return state.authorizationUrl === null
      ? base
      : { ...base, url: withoutAccountHints(state.authorizationUrl), needs: "open_url" as const };
  }
  switch (interaction.type) {
    case "browser":
      return {
        ...base,
        url: withoutAccountHints(interaction.url),
        ...(interaction.acceptsCallback === true ? { acceptsCallback: true } : {}),
        // A consent prompt is the user's to accept, in Settings.
        needs: interaction.requiresConsent ? ("settings" as const) : ("open_url" as const),
      };
    case "deviceCode":
      return {
        ...base,
        url: interaction.url,
        userCode: interaction.userCode,
        needs: "open_url" as const,
      };
    case "credentials": {
      const field = interaction.fields.length === 1 ? interaction.fields[0] : undefined;
      return field !== undefined && !field.secret
        ? {
            ...base,
            // Antigravity's code login shows the code on the page this link opens.
            ...(state.authorizationUrl === null
              ? {}
              : { url: withoutAccountHints(state.authorizationUrl) }),
            codeLabel: field.label,
            needs: "code" as const,
          }
        : { ...base, needs: "settings" as const };
    }
    // Saving a login unencrypted is the user's decision, not the agent's.
    case "plaintextStorage":
    case "terminal":
      return { ...base, needs: "settings" as const };
  }
};

const sameStep = (left: ProviderAuthState, right: ProviderAuthState) =>
  left.phase === right.phase &&
  left.flowId === right.flowId &&
  left.authorizationUrl === right.authorizationUrl &&
  (left.interaction?.id ?? null) === (right.interaction?.id ?? null);

/** Waits for the flow to move past `from`: a new step for the user, or its end. */
const awaitSignIn = Effect.fn("ProviderMcp.awaitSignIn")(function* (
  instanceId: ProviderInstanceId,
  owner: string,
  from: ProviderAuthState,
  timeoutMs: number,
) {
  if (!SIGN_IN_ACTIVE.has(from.phase)) return from;
  const auth = yield* ProviderAuthService.ProviderAuthService;
  let latest = from;
  const moved = yield* auth.subscribe({ instanceId }, owner).pipe(
    Stream.tap((state) =>
      Effect.sync(() => {
        latest = state;
      }),
    ),
    Stream.filter((state) => !sameStep(state, from)),
    Stream.runHead,
    Effect.timeoutOption(timeoutMs),
  );
  // On timeout, the latest message (e.g. a hint while starting) still reaches the caller.
  return Option.getOrElse(Option.flatten(moved), () => latest);
});

/** The saved machine-wide entry with `enabled` set; an older `config.enabled` flag follows it. */
const withEnabled = (
  instance: ProviderInstanceConfig,
  enabled: boolean,
): ProviderInstanceConfig => {
  const config = instance.config;
  const legacyFlag =
    config !== null && typeof config === "object" && !Array.isArray(config) && "enabled" in config;
  return {
    ...instance,
    enabled,
    ...(legacyFlag ? { config: { ...(config as Record<string, unknown>), enabled } } : {}),
  };
};

const setEnabled = Effect.fn("ProviderMcp.setEnabled")(function* (
  provider: ServerProvider,
  enabled: boolean,
) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const current = yield* settings.getSettings;
  // The machine-wide entry, not one with project overrides laid over it.
  const saved = current.providerInstances[provider.instanceId] ?? { driver: provider.driver };
  // Saving the same value would still rebuild a default instance that has no `enabled` key.
  if (resolveProviderInstanceEnabled(saved) === enabled) return { provider };
  // Looked up afresh on every check: the instance is replaced when it rebuilds, and missing from
  // the registry while it does. Missing counts as settled only once it is listed unavailable.
  const settledAt = Effect.fn("ProviderMcp.settledAt")(function* (expected: boolean) {
    const live = yield* instances.getInstance(provider.instanceId);
    if (live !== undefined) return live.enabled === expected;
    const unavailable = yield* instances.listUnavailable;
    return unavailable.some((entry) => entry.instanceId === provider.instanceId);
  });
  const settled = yield* Effect.scoped(
    Effect.gen(function* () {
      const changes = yield* instances.subscribeChanges;
      const next = yield* settings.updateProviderInstance({
        operation: "upsert",
        instanceId: provider.instanceId,
        instance: withEnabled(saved, enabled),
      });
      // A project setting can keep the instance as it was; it may still rebuild, so wait for that.
      const derived = deriveProviderInstanceConfigMap(next)[provider.instanceId];
      const expected = derived === undefined ? enabled : resolveProviderInstanceEnabled(derived);
      const reached = (yield* settledAt(expected))
        ? true
        : Option.isSome(
            Option.flatten(
              yield* Stream.fromSubscription(changes).pipe(
                Stream.mapEffect(() => settledAt(expected)),
                Stream.filter((done) => done),
                Stream.runHead,
                Effect.timeoutOption(RECONCILE_WAIT_MS),
              ),
            ),
          );
      if (!reached) return "pending" as const;
      return expected === enabled ? ("applied" as const) : ("overridden" as const);
    }),
  );
  const after = yield* findProvider(
    provider.instanceId,
    yield* registry.refreshInstance(provider.instanceId),
  );
  return settled === "applied"
    ? { provider: after }
    : {
        provider: after,
        message:
          settled === "overridden"
            ? "Saved machine-wide, but a project setting overrides it there."
            : "Saved. The provider has not picked up the change yet; check it again shortly.",
      };
});

/** Refuses a credential change that would stop the calling thread's own provider session. */
const refuseOwnProvider = Effect.fn("ProviderMcp.refuseOwnProvider")(function* (
  instanceId: ProviderInstanceId,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const caller = scope.thread?.providerInstanceId;
  if (caller === undefined) return;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const target = (yield* instances.getInstance(instanceId))?.auth?.credentialBinding;
  const own = (yield* instances.getInstance(caller))?.auth?.credentialBinding;
  const shared =
    target !== undefined &&
    own !== undefined &&
    target.key === own.key &&
    target.owner === own.owner;
  if (caller === instanceId || shared) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Changing this provider's sign-in stops its running sessions, including this thread's. Run it from a thread on another provider, or from `iglo.code provider login`.",
    });
  }
});

export const layer = McpToolAccess.toLayer(ProviderToolkit, {
  provider_fleet: McpToolAccess.reads(({ recheck }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const registry = yield* ProviderRegistry.ProviderRegistry;
      const links = yield* PeerLinks.PeerLinks;
      const here = {
        environmentId: scope.environmentId,
        label: "This environment",
        here: true,
        providers: (recheck === true
          ? yield* registry.refresh()
          : yield* registry.getProviders
        ).map(summarize),
      };
      // A caller fenced by a lower-access link may not learn this machine's other links.
      const fenced = fencingLinkOrigin(yield* readCaller()) !== undefined;
      const linked =
        fenced || scope.linkedEnvironments === false || links.disabled !== undefined
          ? []
          : yield* links.names.pipe(Effect.orElseSucceed(() => []));
      // Through the same forwarding as every linked read, so a fenced caller is refused per peer.
      const forwarding = yield* PeerForwarding.PeerForwarding;
      const others = yield* Effect.forEach(
        linked,
        (link) =>
          forwarding
            .call(scope, ProviderToolkit.tools["provider_status"], link.environmentId, {
              environmentId: link.environmentId,
              ...(recheck === true ? { recheck: true } : {}),
            })
            .pipe(
              Effect.timeoutOrElse({
                duration: PEER_TIMEOUT,
                orElse: () =>
                  Effect.fail(
                    new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: "The linked environment did not answer in time.",
                    }),
                  ),
              }),
              Effect.map((result) => ({
                environmentId: link.environmentId,
                label: link.label,
                here: false,
                providers: result.providers,
              })),
              Effect.catch((error) =>
                Effect.succeed({
                  environmentId: link.environmentId,
                  label: link.label,
                  here: false,
                  error: error.message,
                  providers: [],
                }),
              ),
            ),
        { concurrency: 4 },
      );
      return { environments: [here, ...others] };
    }),
  ),
  provider_status: McpToolAccess.reads(({ instanceId, recheck }) =>
    Effect.gen(function* () {
      const registry = yield* ProviderRegistry.ProviderRegistry;
      const providers =
        recheck !== true
          ? yield* registry.getProviders
          : instanceId === undefined
            ? yield* registry.refresh()
            : yield* recheckInstance(instanceId);
      if (instanceId === undefined) return { providers: providers.map(summarize) };
      const provider = yield* findProvider(instanceId, providers);
      const installation = yield* ProviderInstallation.ProviderInstallation;
      // A read: installer output can name paths and hosts, so only provider_install returns it.
      const install = installation.canInstall(provider.driver)
        ? Option.flatten(yield* currentInstall(instanceId).pipe(Effect.option)).pipe(
            Option.map(({ output: _output, ...state }) => state),
          )
        : Option.none();
      return {
        providers: [summarize(provider)],
        ...(Option.isSome(install) ? { install: install.value } : {}),
      };
    }),
  ),
  provider_install: McpToolAccess.writesEnvironment(
    ({ instanceId, action, operationId, timeoutMs }) =>
      Effect.gen(function* () {
        const provider = yield* findProvider(instanceId);
        if (action === "enable" || action === "disable") {
          const caller = (yield* McpInvocationContext.McpInvocationContext).thread
            ?.providerInstanceId;
          if (action === "disable" && caller === instanceId) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message:
                "This thread runs on that provider, so disabling it would stop this thread. Run it from a thread on another provider, or from `iglo.code provider disable`.",
            });
          }
          const after = yield* setEnabled(provider, action === "enable").pipe(
            Effect.catchTags({
              ServerSettingsError: () =>
                Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Could not save the provider setting.",
                  }),
                ),
            }),
          );
          return {
            done: true,
            provider: summarize(after.provider),
            ...(after.message === undefined ? {} : { message: after.message }),
          };
        }
        const installation = yield* ProviderInstallation.ProviderInstallation;
        if (action === "update") {
          if (provider.versionAdvisory?.canUpdate !== true) {
            const command = provider.versionAdvisory?.updateCommand;
            return yield* invalid(
              `iglo.code cannot update ${provider.driver} here.${command ? ` Its update command is: ${command}` : ""}`,
            );
          }
          const maintenance = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
          const updated = yield* maintenance
            .updateProvider({ provider: provider.driver, instanceId })
            .pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.reason,
                  }),
              ),
            );
          const after = updated.providers.find((candidate) => candidate.instanceId === instanceId);
          // The runner reports a failed command in the provider's update state, not as an error.
          // `unchanged` means the command ran but the new version could not be verified.
          if (
            after?.updateState?.status === "failed" ||
            after?.updateState?.status === "unchanged"
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: [
                after.updateState.message ??
                  `Updating ${provider.driver} did not take effect. Check it in Settings → Providers.`,
                // The command's own output makes a failure actionable.
                ...(after.updateState.output ? [after.updateState.output.slice(-2_000)] : []),
              ].join("\n"),
            });
          }
          return {
            done: true,
            ...(after?.updateState?.message == null ? {} : { message: after.updateState.message }),
            ...(after === undefined ? {} : { provider: summarize(after) }),
          };
        }
        if (!installation.canInstall(provider.driver)) {
          const docs = provider.setup?.documentationUrl;
          return yield* invalid(
            `${provider.driver} has no official installer iglo.code can run. Install its CLI on that machine${docs === undefined ? "" : ` (${docs})`}, then provider_status with recheck.`,
          );
        }
        if (action === "cancel") {
          const current = Option.flatten(
            yield* currentInstall(instanceId).pipe(Effect.mapError(setupFailure), Effect.option),
          );
          if (
            Option.isNone(current) ||
            current.value.operationId === null ||
            INSTALL_SETTLED.has(current.value.phase)
          ) {
            return { done: true, message: "Nothing is installing." };
          }
          const cancelled = yield* installation
            .cancel({ instanceId, operationId: current.value.operationId })
            .pipe(Effect.mapError(setupFailure));
          return yield* installResult(instanceId, cancelled);
        }
        if (operationId !== undefined) {
          // Waiting on a known install never starts another, even if this one already ended.
          const current = Option.flatten(
            yield* currentInstall(instanceId).pipe(Effect.mapError(setupFailure), Effect.option),
          );
          if (Option.isNone(current) || current.value.operationId !== operationId) {
            const result = Option.isSome(current)
              ? yield* installResult(instanceId, current.value)
              : { done: true };
            return { ...result, done: true, message: "That install already ended." };
          }
          const settled = yield* awaitInstall(current.value, instanceId, waitMs(timeoutMs)).pipe(
            Effect.mapError(setupFailure),
          );
          return yield* installResult(instanceId, settled);
        }
        // A start while one runs joins it.
        const started = yield* installation
          .start({ instanceId })
          .pipe(Effect.mapError(setupFailure));
        const settled = yield* awaitInstall(started, instanceId, waitMs(timeoutMs)).pipe(
          Effect.mapError(setupFailure),
        );
        return yield* installResult(instanceId, settled);
      }),
  ),
  provider_sign_in: McpToolAccess.writesEnvironment(
    ({ instanceId, action, methodId, callbackUrl, code, timeoutMs }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const owner = signInOwner(scope);
        const auth = yield* ProviderAuthService.ProviderAuthService;
        if (action !== "status" && (callbackUrl !== undefined || code !== undefined)) {
          return yield* invalid("Pass `callbackUrl` or `code` with action status.");
        }
        const current = yield* auth.subscribe({ instanceId }, owner).pipe(
          Stream.runHead,
          Effect.mapError(setupFailure),
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail(invalid("This provider reported no sign-in state.")),
              onSome: Effect.succeed,
            }),
          ),
        );
        let state: ProviderAuthState;
        if (action === "sign_out") {
          yield* refuseOwnProvider(instanceId);
          // Signing out stops sessions first; a provider that cannot sign out would lose them for nothing.
          const target = yield* findProvider(instanceId);
          if (target.auth.canLogout === false) {
            return yield* invalid(
              "This provider cannot sign out from iglo.code. Sign out with its own CLI on that machine.",
            );
          }
          state = yield* auth.logout({ instanceId }).pipe(Effect.mapError(setupFailure));
        } else if (action === "start") {
          yield* refuseOwnProvider(instanceId);
          // Every sign-in stops the provider's sessions first, so refuse one MCP cannot drive.
          const methods = current.methods ?? [];
          const chosen =
            methodId === undefined ? methods : methods.filter((method) => method.id === methodId);
          const drivable = methods.filter((method) => method.type !== "terminal");
          if (chosen.length > 0 && chosen.every((method) => method.type === "terminal")) {
            return yield* invalid(
              drivable.length === 0
                ? "This sign-in runs in a terminal, which only Settings → Providers can show. Start it there."
                : `That sign-in runs in a terminal, which only Settings → Providers can show. Choose method ${drivable.map((method) => method.id).join(" or ")} instead (methodId, or --method in the CLI).`,
            );
          }
          // Without a choice the provider may pick its terminal method, after stopping sessions.
          if (methodId === undefined && drivable.length > 0 && drivable.length < methods.length) {
            return yield* invalid(
              `Choose a sign-in method (methodId, or --method in the CLI): ${drivable.map((method) => `${method.id} (${method.name})`).join(", ")}.`,
            );
          }
          const started = yield* auth
            .start({ instanceId, ...(methodId === undefined ? {} : { methodId }) }, owner, {
              // Refused where the method is resolved, before any session stops.
              refuseTerminal: true,
            })
            .pipe(Effect.mapError(setupFailure));
          // `start` answers with the raw flow; the subscription adds the step the user takes.
          const head = Option.flatten(
            yield* auth.subscribe({ instanceId }, owner).pipe(Stream.runHead, Effect.option),
          );
          const latest = Option.getOrElse(head, () => started);
          state =
            latest.phase === "starting" || latest.phase === "verifying"
              ? yield* awaitSignIn(instanceId, owner, latest, waitMs(timeoutMs)).pipe(
                  Effect.mapError(setupFailure),
                )
              : latest;
        } else if (action === "cancel") {
          state =
            current.flowId === null
              ? current
              : yield* auth
                  .cancel({ instanceId, flowId: current.flowId }, owner)
                  .pipe(Effect.mapError(setupFailure));
        } else if (callbackUrl !== undefined || code !== undefined) {
          const flowId = current.flowId;
          if (flowId === null || current.phase !== "waiting") {
            return yield* invalid("No sign-in is waiting for this. Start one with action start.");
          }
          if (callbackUrl !== undefined) {
            state = yield* auth
              .complete({ instanceId, flowId, callbackUrl }, owner)
              .pipe(Effect.mapError(setupFailure));
          } else {
            const interaction = current.interaction ?? null;
            const field =
              interaction?.type === "credentials" && interaction.fields.length === 1
                ? interaction.fields[0]
                : undefined;
            if (interaction === null || field === undefined || field.secret) {
              return yield* invalid(
                "This sign-in does not take a code here. Secrets are entered by the user in Settings → Providers.",
              );
            }
            state = yield* auth
              .respond(
                {
                  instanceId,
                  flowId,
                  interactionId: interaction.id,
                  response: { type: "credentials", values: { [field.name]: code! } },
                },
                owner,
              )
              .pipe(Effect.mapError(setupFailure));
          }
          state = yield* awaitSignIn(instanceId, owner, state, waitMs(timeoutMs)).pipe(
            Effect.mapError(setupFailure),
          );
        } else {
          // Long-polls: returns once the user finishes a step, or with the same step on timeout.
          state = yield* awaitSignIn(instanceId, owner, current, waitMs(timeoutMs)).pipe(
            Effect.mapError(setupFailure),
          );
        }
        let view = signInView(state);
        if (view.needs === "settings" && state.flowId !== null) {
          // A step only Settings can show would strand this flow and block Settings from
          // starting its own, so it ends here and Settings starts fresh.
          const flowId = state.flowId;
          state = yield* auth
            .cancel({ instanceId, flowId }, owner)
            .pipe(Effect.orElseSucceed(() => state));
          view = {
            ...signInView(state),
            needs: "settings",
            message:
              "This sign-in needs a step only Settings → Providers can show. Start it there.",
          };
        }
        const registry = yield* ProviderRegistry.ProviderRegistry;
        const provider =
          state.phase === "succeeded" || action === "sign_out"
            ? yield* findProvider(instanceId, yield* registry.refreshInstance(instanceId)).pipe(
                Effect.option,
              )
            : Option.none();
        return {
          ...view,
          ...(Option.isSome(provider) ? { provider: summarize(provider.value) } : {}),
        };
      }),
  ),
});
