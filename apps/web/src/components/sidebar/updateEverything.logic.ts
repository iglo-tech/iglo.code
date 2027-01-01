import {
  machineUnavailableReason,
  managedMachineUpdateDenial,
  serverUpdateSkipReason,
  UPDATE_ON_THAT_MACHINE,
  type UpdatableMachine,
} from "@t3tools/client-runtime/update-servers";
import { refusedUpdateReason, type ServerUpdateState } from "@t3tools/client-runtime/state/server";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSelfUpdateCapability } from "@t3tools/contracts/environment";
import type { DesktopUpdateChannel } from "@t3tools/contracts/ipc";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import { cliReleaseChannelOf, desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import { isProviderUpdateActive } from "@t3tools/client-runtime/provider-update";
import { getLocale, type M, mSource, msg, plural, part } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import {
  resolveServerSelfUpdateCapability,
  resolveVersionMismatch,
  supportsDesktopAppUpdate,
} from "~/versionSkew";
import {
  countUpdatedProviders,
  type ProviderUpdateRunOutcome,
} from "@t3tools/client-runtime/provider-update-all";
import type { ServerUpdateOutcome, ServerUpdateTarget } from "../ServerUpdateAction";

export interface UpdateEverythingMachine extends UpdatableMachine {
  readonly serverConfig: {
    readonly environment: ServerConfig["environment"];
    readonly settings: Pick<ServerConfig["settings"], "continueThreadsAfterServerUpdate">;
    readonly managedPolicy?: ServerConfig["managedPolicy"];
    readonly refusedUpdates?: NonNullable<ServerConfig["refusedUpdates"]>;
  } | null;
  readonly hostedByThisApp: boolean;
}

export interface RestartingMachine {
  readonly environmentId: EnvironmentId;
  readonly continuesThreads: boolean;
}

const isRunningThreadStatus = (status: string) =>
  status === "preparing" || status === "starting" || status === "running";

export type UpdateActiveThreadShell = Pick<
  OrchestrationV2ThreadShell,
  | "activityRunStatus"
  | "status"
  | "delegateQuotaPaused"
  | "pendingBackgroundTasks"
  | "runningSubagentCount"
  | "distinctRunningSubagentCount"
  | "runningSubagentChildren"
  | "archivedAt"
  | "deletedAt"
  | "providerInstanceId"
>;

/**
 * Whether a thread has active work on its own machine: an active run, non-subagent awaited
 * background work (such as a local job), or a provider-native subagent without its own child
 * shell. Delegated child threads are counted on their own shells instead, avoiding double counts
 * and quota-paused false positives.
 */
export function isThreadRunningForUpdate(thread: UpdateActiveThreadShell): boolean {
  if (thread.deletedAt !== null || thread.delegateQuotaPaused) return false;
  if (isRunningThreadStatus(thread.activityRunStatus ?? thread.status)) return true;
  const tasks = (thread.pendingBackgroundTasks ?? []).filter(
    (task) =>
      !isPullRequestWatchTask(task) &&
      (task.kind !== "subagent" ||
        (task.childThreadId === undefined && task.remoteChild === undefined)),
  );
  if (backgroundWorkHoldsCompletion(tasks)) return true;
  return (
    thread.archivedAt === null &&
    thread.runningSubagentChildren !== undefined &&
    (thread.distinctRunningSubagentCount ?? thread.runningSubagentCount ?? 0) >
      thread.runningSubagentChildren.length
  );
}

export function countRunningThreadsForUpdate(
  threads: ReadonlyArray<UpdateActiveThreadShell>,
  providerInstanceIds?: ReadonlyArray<ProviderInstanceId>,
): number {
  const instances = providerInstanceIds === undefined ? null : new Set(providerInstanceIds);
  let count = 0;
  for (const thread of threads) {
    if (instances !== null && !instances.has(thread.providerInstanceId)) continue;
    if (isThreadRunningForUpdate(thread)) count += 1;
  }
  return count;
}

export function collectRestartingMachines(
  machines: ReadonlyArray<UpdateEverythingMachine>,
  servers: ReadonlyArray<Pick<ServerUpdateTarget, "environmentId">>,
  installsLocal: boolean,
): RestartingMachine[] {
  const updated = new Set(servers.map((server) => server.environmentId));
  return machines.flatMap((machine) => {
    const config = machine.serverConfig;
    if (
      config === null ||
      !machine.connected ||
      !(updated.has(machine.environmentId) || (installsLocal && machine.hostedByThisApp))
    ) {
      return [];
    }
    return [
      {
        environmentId: machine.environmentId,
        continuesThreads: config.settings.continueThreadsAfterServerUpdate === true,
      },
    ];
  });
}

export interface SkippedMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly reason: string;
}

/** The registry can know a release this app's own check has not found yet. Only a newer release on
 * the app's track raises the version servers move to. */
export function resolveFleetTargetVersion(
  appTarget: string,
  registryVersion: string | null,
): string {
  return registryVersion !== null &&
    cliReleaseChannelOf(registryVersion) === cliReleaseChannelOf(appTarget) &&
    compareSemverVersions(registryVersion, appTarget) > 0
    ? registryVersion
    : appTarget;
}

/** Skip current and app-hosted servers; the latter update with the app and would relaunch mid-run.
 * Desktop-managed servers use their own feed. Each server's updater checks that it can install the
 * release before it restarts, so no registry precheck runs here. */
export function collectServerUpdateTargets(
  machines: ReadonlyArray<UpdateEverythingMachine>,
  targetVersion: string,
  resolve: MessageResolver = mSource,
): {
  readonly targets: ServerUpdateTarget[];
  readonly skipped: SkippedMachine[];
  /** A server refused this release itself, so nothing else tells the user it is behind. */
  readonly hasRefusal: boolean;
} {
  const targets: ServerUpdateTarget[] = [];
  const skipped: SkippedMachine[] = [];
  let hasRefusal = false;
  for (const machine of machines) {
    const config = machine.serverConfig;
    if (machine.hostedByThisApp) continue;
    if (
      config !== null &&
      resolveVersionMismatch(config.environment.serverVersion, targetVersion) === null
    ) {
      continue;
    }
    const skip = (reason: string) =>
      skipped.push({ environmentId: machine.environmentId, label: machine.label, reason });
    const reason = serverUpdateSkipReason(machine, targetVersion, resolve);
    const selfUpdate = resolveServerSelfUpdateCapability(config);
    if (config === null || selfUpdate === null || reason !== null) {
      skip(reason ?? resolve(msg("not connected")));
      continue;
    }
    const serverChannel = cliReleaseChannelOf(config.environment.serverVersion);
    // A desktop app installs its own track's newest release. Nightly builds run ahead of Stable, so a
    // Nightly host behind a Stable target has something newer; a Stable host may not.
    if (
      serverChannel !== cliReleaseChannelOf(targetVersion) &&
      (selfUpdate !== "desktop-managed" || serverChannel === "stable")
    ) {
      skip(resolve(msg`on the ${{ channel: serverChannel }} channel`));
      continue;
    }
    const refusal = refusedUpdateReason(config, targetVersion);
    if (refusal !== null) {
      skip(refusal);
      hasRefusal = true;
      continue;
    }
    const target: ServerUpdateTarget = {
      environmentId: machine.environmentId,
      serverLabel: machine.label,
      selfUpdate,
      desktopAppUpdate: supportsDesktopAppUpdate(config),
      targetVersion,
    };
    targets.push(target);
  }
  return { targets, skipped, hasRefusal };
}

/**
 * `settled` holds the provider lists update requests returned. Provider pushes are debounced, so
 * an update a request already finished can still show as running here. Only that same update
 * (same start) counts as finished. A queued update has no start yet, so a finished one can hide
 * it; the server still refuses a restart while an installer runs.
 */
export function activeProviderUpdateReason(
  providers:
    | ReadonlyArray<Pick<ServerProvider, "driver" | "instanceId" | "updateState">>
    | undefined,
  resolve: MessageResolver = mSource,
  settled?: ReadonlyArray<Pick<ServerProvider, "instanceId" | "updateState">>,
): string | null {
  const finishedElsewhere = (provider: Pick<ServerProvider, "instanceId" | "updateState">) =>
    settled?.some(
      (candidate) =>
        candidate.instanceId === provider.instanceId &&
        candidate.updateState?.finishedAt != null &&
        (provider.updateState?.startedAt == null ||
          candidate.updateState.startedAt === provider.updateState.startedAt),
    ) === true;
  const active = providers?.find(
    (provider) => isProviderUpdateActive(provider) && !finishedElsewhere(provider),
  );
  if (!active) return null;
  const name = PROVIDER_DISPLAY_NAMES[active.driver] ?? active.driver;
  return `${name} · ${active.updateState?.message ?? resolve(msg("already updating"))}`;
}

/** The latest release on the track a fleet switches to, as a connected server reports it. */
export interface ChannelSwitchRelease {
  readonly channel: DesktopUpdateChannel;
  readonly version: string;
  readonly databaseMigration: number | undefined;
}

/** Components pass `useMessages()` so labels follow a language switch. */
export const channelSwitchLabel = (
  channel: DesktopUpdateChannel,
  resolve: MessageResolver = mSource,
) =>
  channel === "nightly"
    ? resolve(msg({ context: "release track" })`Nightly`)
    : resolve(msg({ context: "release track" })`Stable`);

/** Stable and Nightly each build their own commits, so either can hold migrations the other lacks.
 * Crossing tracks needs proof that the target release knows every migration the database holds. */
const crossesTrack = (fromVersion: string, release: ChannelSwitchRelease) =>
  desktopUpdateChannelOf(fromVersion) !== release.channel;

type ChannelSwitchBlock = "server-predates-checks" | "release-predates-checks" | "unsupported";

function channelSwitchBlock(
  fromVersion: string,
  release: ChannelSwitchRelease,
  currentMigration: number | undefined,
): ChannelSwitchBlock | null {
  if (!crossesTrack(fromVersion, release)) return null;
  // Servers and releases from before this check report no migration number.
  if (currentMigration === undefined) return "server-predates-checks";
  // A release without a readable release.json cannot prove a crossing safe.
  if (release.databaseMigration === undefined) return "release-predates-checks";
  return currentMigration > release.databaseMigration ? "unsupported" : null;
}

function channelSwitchBlockReason(
  fromVersion: string,
  release: ChannelSwitchRelease,
  currentMigration: number | undefined,
  resolve: MessageResolver,
): string | null {
  const block = channelSwitchBlock(fromVersion, release, currentMigration);
  if (block === null) return null;
  const from = channelSwitchLabel(desktopUpdateChannelOf(fromVersion), resolve);
  const to = channelSwitchLabel(release.channel, resolve);
  const version = release.version;
  switch (block) {
    case "server-predates-checks":
      return resolve(msg`its server predates database checks; update it on ${{ from }} first`);
    case "release-predates-checks":
      return resolve(
        msg`${{ version }} does not say which database changes it supports, so the switch cannot be checked`,
      );
    case "unsupported":
      return resolve(
        msg`its database has changes ${{ version }} does not support yet; stay on ${{ from }} until ${{ to }} has them`,
      );
  }
}

function localChannelSwitchBlockReason(
  fromVersion: string,
  release: ChannelSwitchRelease,
  block: ChannelSwitchBlock,
  resolve: MessageResolver,
): string {
  const from = channelSwitchLabel(desktopUpdateChannelOf(fromVersion), resolve);
  const to = channelSwitchLabel(release.channel, resolve);
  const version = release.version;
  switch (block) {
    case "server-predates-checks":
      return resolve(
        msg`This app cannot switch: its server predates database checks; update it on ${{ from }} first.`,
      );
    case "release-predates-checks":
      return resolve(
        msg`This app cannot switch: ${{ version }} does not say which database changes it supports, so the switch cannot be checked.`,
      );
    case "unsupported":
      return resolve(
        msg`This app cannot switch: its database has changes ${{ version }} does not support yet; stay on ${{ from }} until ${{ to }} has them.`,
      );
  }
}

/** This app's reinstall restarts every server it hosts, so each of their databases must allow the
 * switch. `backendCount` is the desktop's own inventory: a backend still starting has no client
 * entry yet. A cached config can outlive its connection, so only a connected server's head counts.
 * With Local environment off this app runs no server, so its reinstall restarts none. */
export function localSwitchBlockReason(
  appVersion: string,
  release: ChannelSwitchRelease,
  hosted: ReadonlyArray<{
    readonly connected: boolean;
    readonly databaseMigration: number | undefined;
  }>,
  backendCount: number,
  localEnvironmentEnabled: boolean,
  resolve: MessageResolver = mSource,
): string | null {
  if (!localEnvironmentEnabled || !crossesTrack(appVersion, release)) return null;
  if (
    hosted.length === 0 ||
    hosted.length < backendCount ||
    hosted.some((server) => !server.connected)
  ) {
    return resolve(
      msg(
        "This app cannot switch: its server is not connected, so its database cannot be checked.",
      ),
    );
  }
  const block = hosted
    .map((server) => channelSwitchBlock(appVersion, release, server.databaseMigration))
    .find((reason): reason is ChannelSwitchBlock => reason !== null);
  return block === undefined
    ? null
    : localChannelSwitchBlockReason(appVersion, release, block, resolve);
}

/** Servers move to the release; desktop-managed hosts reinstall their app on its track. A desktop
 * host already current gets a track-only request, since its saved track may still differ. */
export function collectChannelSwitchTargets(
  machines: ReadonlyArray<UpdateEverythingMachine>,
  release: ChannelSwitchRelease,
  resolve: MessageResolver = mSource,
): { readonly targets: ServerUpdateTarget[]; readonly skipped: SkippedMachine[] } {
  const targets: ServerUpdateTarget[] = [];
  const skipped: SkippedMachine[] = [];
  for (const machine of machines) {
    const config = machine.serverConfig;
    if (machine.hostedByThisApp) continue;
    const skip = (reason: string) =>
      skipped.push({ environmentId: machine.environmentId, label: machine.label, reason });
    const target = (
      selfUpdate: ServerSelfUpdateCapability,
      targetVersion: string,
    ): ServerUpdateTarget => ({
      environmentId: machine.environmentId,
      serverLabel: machine.label,
      selfUpdate,
      desktopAppUpdate: config !== null && supportsDesktopAppUpdate(config),
      targetVersion,
      ...(selfUpdate === "desktop-managed" ? { channel: release.channel } : {}),
      ...(release.databaseMigration === undefined
        ? {}
        : { targetDatabaseMigration: release.databaseMigration }),
    });
    const serverVersion = config?.environment.serverVersion;
    const sameTrack = serverVersion !== undefined && isOnTrack(serverVersion, release.channel);
    if (
      config !== null &&
      sameTrack &&
      resolveVersionMismatch(serverVersion, release.version) === null
    ) {
      const move = trackSwitchMove(config, true, resolve);
      if (
        !("skip" in move) &&
        move.selfUpdate === "desktop-managed" &&
        machineUnavailableReason(machine, resolve) === null &&
        managedMachineUpdateDenial(config, release.version, resolve) === undefined
      ) {
        targets.push({ ...target(move.selfUpdate, serverVersion), trackOnly: true });
      }
      continue;
    }
    const unavailable = machineUnavailableReason(machine, resolve);
    if (config === null || serverVersion === undefined || unavailable !== null) {
      skip(unavailable ?? resolve(msg("not connected")));
      continue;
    }
    const managedDenial = managedMachineUpdateDenial(config, release.version, resolve);
    if (managedDenial !== undefined) {
      skip(managedDenial);
      continue;
    }
    const move = trackSwitchMove(config, sameTrack, resolve);
    if ("skip" in move) {
      skip(move.skip);
      continue;
    }
    const blocked = channelSwitchBlockReason(
      serverVersion,
      release,
      config.environment.databaseMigration,
      resolve,
    );
    if (blocked !== null) {
      skip(blocked);
      continue;
    }
    // Service launchers only accept newer versions, so leaving for an older release is manual.
    if (
      move.selfUpdate === "boot-service" &&
      compareSemverVersions(release.version, serverVersion) <= 0
    ) {
      skip(
        resolve(
          msg`run \`${{ command: `iglo.code update --channel ${release.channel === "nightly" ? "nightly" : "stable"} --allow-downgrade` }}\` there`,
        ),
      );
      continue;
    }
    const refusal = refusedUpdateReason(config, release.version);
    if (refusal !== null) {
      skip(refusal);
      continue;
    }
    targets.push(target(move.selfUpdate, release.version));
  }
  return { targets, skipped };
}

/** A remote host on the other track that a switch can still move, for retrying a partial switch. */
export function awaitsTrackSwitch(
  machine: Pick<UpdateEverythingMachine, "serverConfig" | "hostedByThisApp">,
  channel: DesktopUpdateChannel,
  m: M,
): boolean {
  const config = machine.serverConfig;
  return (
    !machine.hostedByThisApp &&
    config !== null &&
    !isOnTrack(config.environment.serverVersion, channel) &&
    !("skip" in trackSwitchMove(config, false, m))
  );
}

function isOnTrack(version: string, channel: DesktopUpdateChannel): boolean {
  return cliReleaseChannelOf(version) !== "preview" && desktopUpdateChannelOf(version) === channel;
}

/** How a switch moves a host, or why it never can from here, whatever the release. */
function trackSwitchMove(
  config: NonNullable<UpdateEverythingMachine["serverConfig"]>,
  sameTrack: boolean,
  resolve: MessageResolver,
): { readonly selfUpdate: ServerSelfUpdateCapability } | { readonly skip: string } {
  if (cliReleaseChannelOf(config.environment.serverVersion) === "preview") {
    return { skip: resolve(msg("runs a preview build")) };
  }
  const selfUpdate = resolveServerSelfUpdateCapability(config);
  if (selfUpdate === null) return { skip: resolve(msg("needs a manual update")) };
  if (selfUpdate !== "desktop-managed") return { selfUpdate };
  if (config.environment.capabilities.desktopAppChannelSwitch !== true) {
    return {
      skip: resolve(
        sameTrack ? UPDATE_ON_THAT_MACHINE : msg("change the update track on that machine"),
      ),
    };
  }
  // Squirrel.Mac renames the bundle for the new track and then cannot relaunch it.
  if (!sameTrack && config.environment.platform.os === "darwin") {
    return { skip: resolve(msg("switch the Mac app on that Mac")) };
  }
  return { selfUpdate };
}

export interface UpdateEverythingSteps<Server> {
  readonly machines: ReadonlyArray<UpdateRunMachine>;
  readonly prepareLocal: () => Promise<string | null>;
  readonly updateProvider: (
    machine: UpdateRunMachine,
    provider: UpdateRunMachine["providers"][number],
  ) => Promise<ProviderUpdateRunOutcome>;
  readonly stageServers?: () => ReadonlyMap<EnvironmentId, Promise<unknown>>;
  readonly activeProviderUpdate: (id: EnvironmentId) => string | null;
  readonly providersFinished: (
    id: EnvironmentId,
    failure: string | null,
    restart: boolean,
    unverified?: boolean,
  ) => void;
  readonly updateServer: (
    target: ServerUpdateTarget,
    providerFailure: string | null,
  ) => Promise<Server>;
  readonly waitForHandoff: (id: EnvironmentId, finished: Promise<Server>) => Promise<void>;
}

/** Each server waits for its own installers. A desktop restart still waits for every handoff. */
export async function runUpdateEverything<Server>(steps: UpdateEverythingSteps<Server>) {
  const staged = new Map(
    Array.from(steps.stageServers?.() ?? [], ([id, stage]) => [id, stage.catch(() => undefined)]),
  );
  const [localVersion, remote] = await Promise.all([
    steps.prepareLocal(),
    Promise.all(
      steps.machines.map(async (machine) => {
        const { environmentId, server } = machine;
        const providers = await Promise.all(
          machine.providers.map((provider) => steps.updateProvider(machine, provider)),
        );
        // A dropped request or duplicate rejection can leave an installer running.
        const failures = providers.filter((outcome) => outcome.status !== "updated");
        const unsafe = failures.find(
          (outcome) =>
            outcome.status === "interrupted" ||
            (outcome.status === "failed" && !outcome.safeToRestart),
        );
        // A finished installer that only lacks proof of its version is safe to restart over.
        const issue =
          unsafe ?? failures.find((outcome) => outcome.status !== "unverified") ?? failures[0];
        const message = issue?.line ?? null;
        const restart = server !== null && !unsafe;
        steps.providersFinished(environmentId, message, restart, issue?.status === "unverified");
        if (!restart) return { providers, servers: [] };
        await staged.get(environmentId);
        const active = steps.activeProviderUpdate(environmentId);
        if (active !== null) {
          steps.providersFinished(environmentId, active, false);
          return {
            providers: [
              ...providers,
              { status: "failed" as const, line: machine.label + " · " + active },
            ],
            servers: [],
          };
        }
        const finished = steps.updateServer(server, message);
        await steps.waitForHandoff(environmentId, finished);
        return { providers, servers: [finished] };
      }),
    ),
  ]);
  return {
    localVersion,
    providers: remote.flatMap((run) => run.providers),
    servers: remote.flatMap((run) => run.servers),
  };
}

export type UpdateRunMachineStatus =
  | "providers"
  | "waiting"
  | "downloading"
  | "restarting"
  | "done"
  | "unverified"
  | "failed";

export interface UpdateRunMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly providers: ReadonlyArray<Pick<ServerProvider, "driver" | "instanceId">>;
  readonly server: ServerUpdateTarget | null;
  readonly handedOffVersion: string | null;
  readonly startedAt: number;
  readonly result: "done" | "unverified" | "failed" | null;
  readonly failure: string | null;
  readonly providerFailure: string | null;
  /** The provider issue is an update that finished without proof of its version. */
  readonly providerUnverified?: boolean;
}

export interface UpdateEverythingRun {
  /** Track switches retry through their planner, which re-checks each database. */
  readonly trackSwitch?: boolean;
  readonly localVersion: string | null;
  readonly idleWait?: {
    readonly cancel: () => void;
    readonly activity: ReadonlyMap<EnvironmentId, "idle" | "working" | "unavailable">;
  };
  readonly phase: "updating" | "countdown" | "installing";
  readonly restartAt: number | null;
  readonly machines: ReadonlyArray<UpdateRunMachine>;
}

export function resolveUpdateRunMachineStatus(
  machine: UpdateRunMachine,
  serverState: ServerUpdateState,
): UpdateRunMachineStatus {
  if (machine.result !== null) return machine.result;
  if (machine.handedOffVersion !== null) return "restarting";
  if (machine.providers.length > 0) return "providers";
  if (machine.server !== null && serverState.status === "running") {
    return serverState.stage === "resuming" ? "restarting" : "downloading";
  }
  return "waiting";
}

/** "current": the server already runs the target, so retrying it only settles the row. */
export type RestoredRetry = ServerUpdateTarget | "current";

/** A row restored after this app relaunched keeps only its target version, so its retry is
 * rebuilt from the server as it is now, as the dialog would. Null when there is nothing to retry. */
export function resolveRestoredRetry(
  machine: UpdateRunMachine,
  machines: ReadonlyArray<UpdateEverythingMachine>,
  m: M = mSource,
): RestoredRetry | null {
  const targetVersion = machine.handedOffVersion;
  if (machine.result !== "failed" || machine.server !== null || targetVersion === null) return null;
  const current = machines.find(({ environmentId }) => environmentId === machine.environmentId);
  if (current === undefined) return null;
  const config = current.serverConfig;
  if (
    current.connected &&
    config !== null &&
    resolveVersionMismatch(config.environment.serverVersion, targetVersion) === null
  ) {
    return "current";
  }
  return collectServerUpdateTargets([current], targetVersion, m).targets[0] ?? null;
}

export function isServerUpdateHandedOff(state: ServerUpdateState): boolean {
  return state.status === "running" && state.stage === "resuming";
}

export function closeFinishedUpdateRun(run: UpdateEverythingRun): UpdateEverythingRun | null {
  return run.phase === "updating" &&
    run.localVersion === null &&
    run.machines.every((machine) => machine.result === "done")
    ? null
    : run;
}

const UPDATE_SLOW_AFTER_MS = 3 * 60 * 1000;

export function formatUpdateElapsed(ms: number, resolve: MessageResolver = mSource): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return resolve(msg("<1m"));
  if (minutes < 60) return resolve(msg`${{ minutes }}m`);
  return resolve(msg`${{ hours: Math.floor(minutes / 60) }}h ${{ minutes: minutes % 60 }}m`);
}

export interface UpdateRunMachineView {
  readonly machine: UpdateRunMachine;
  readonly status: UpdateRunMachineStatus;
  readonly restoredRetry: RestoredRetry | null;
}

export type UpdateRunLocalState =
  | { readonly status: "downloading"; readonly percent: number | null }
  | { readonly status: "waiting" }
  | null;

export interface UpdateCapsuleView {
  readonly tone: "default" | "slow" | "unverified" | "failed";
  readonly label: string;
  readonly slow?: { readonly status: string; readonly elapsed: string };
  readonly action: "cancel" | "later" | "retry" | "dismiss" | null;
}

export const isUpdateRunMachineActive = (status: UpdateRunMachineStatus) =>
  status !== "done" && status !== "unverified" && status !== "failed";
const isActive = isUpdateRunMachineActive;

export function describeUpdateCapsule(
  run: UpdateEverythingRun,
  machines: ReadonlyArray<UpdateRunMachineView>,
  local: UpdateRunLocalState,
  now: number,
  resolve: MessageResolver = mSource,
): UpdateCapsuleView {
  if (run.idleWait) {
    return { tone: "default", label: resolve(msg("Waiting for idle")), action: "cancel" };
  }
  if (run.phase === "countdown" && run.restartAt !== null) {
    const seconds = Math.max(0, Math.ceil((run.restartAt - now) / 1000));
    return {
      tone: "default",
      label: resolve(msg`Restart in ${{ seconds }}s`),
      action: "later",
    };
  }
  if (run.phase === "installing") {
    return { tone: "default", label: resolve(msg("Restarting…")), action: null };
  }
  const active = machines.filter(({ status }) => isActive(status) && status !== "waiting");
  const slowest = active.toSorted((a, b) => a.machine.startedAt - b.machine.startedAt)[0];
  if (slowest && now - slowest.machine.startedAt >= UPDATE_SLOW_AFTER_MS) {
    return {
      tone: "slow",
      label: slowest.machine.label,
      slow: {
        status: resolve(RUN_STATUS_LABELS[slowest.status]),
        elapsed: formatUpdateElapsed(now - slowest.machine.startedAt, resolve),
      },
      action: null,
    };
  }
  const done = machines.filter(({ status }) => status === "done").length;
  if (machines.some(({ status }) => isActive(status))) {
    return {
      tone: "default",
      label: resolve(msg`${{ done }} of ${{ total: machines.length }} updated`),
      action: null,
    };
  }
  if (local?.status === "downloading") {
    return {
      tone: "default",
      label:
        local.percent === null
          ? resolve(msg("Downloading"))
          : resolve(msg`Downloading ${{ percent: Math.floor(local.percent) }}%`),
      action: null,
    };
  }
  const failed = machines.filter(({ status }) => status === "failed");
  if (failed.length > 0) {
    return {
      tone: "failed",
      label:
        failed.length === 1
          ? resolve(msg`${{ machine: failed[0]!.machine.label }} failed`)
          : resolve(
              msg`${plural(
                { count: failed.length },
                {
                  one: part`${{ count: failed.length }} failed`,
                  other: part`${{ count: failed.length }} failed`,
                },
              )}`,
            ),
      action:
        !run.trackSwitch &&
        failed.some(
          ({ machine, restoredRetry }) => machine.server !== null || restoredRetry !== null,
        )
          ? "retry"
          : "dismiss",
    };
  }
  const unverified = machines.filter(({ status }) => status === "unverified");
  if (unverified.length > 0) {
    return {
      tone: "unverified",
      label:
        unverified.length === 1
          ? resolve(msg`${{ machine: unverified[0]!.machine.label }} not verified`)
          : resolve(
              msg`${plural(
                { count: unverified.length },
                {
                  one: part`${{ count: unverified.length }} not verified`,
                  other: part`${{ count: unverified.length }} not verified`,
                },
              )}`,
            ),
      action: "dismiss",
    };
  }
  return {
    tone: "default",
    label: resolve(msg`${{ done }} of ${{ total: machines.length }} updated`),
    action: null,
  };
}

/** `msg()` strings: resolve them with `m` or `useMessages()` where they show. */
export const RUN_STATUS_LABELS: Record<UpdateRunMachineStatus, string> = {
  providers: msg("updating providers"),
  waiting: msg("waiting"),
  downloading: msg("downloading"),
  restarting: msg("restarting"),
  done: msg("done"),
  unverified: msg("not verified"),
  failed: msg("failed"),
};

export interface UpdateEverythingResult {
  readonly localVersion: string | null;
  readonly updatedServers: number;
  readonly updatedProviders: number;
  readonly failures: ReadonlyArray<string>;
  /** Provider updates that finished without proof of their version. */
  readonly unverified?: ReadonlyArray<string>;
  readonly restarting: ReadonlyArray<string>;
}

export function collectUpdateEverythingResult(
  input: {
    readonly localVersion: string | null;
    readonly localFailures: ReadonlyArray<string>;
    readonly servers: ReadonlyArray<{
      readonly label: string;
      readonly outcome: ServerUpdateOutcome;
    }>;
    readonly providers: ReadonlyArray<ProviderUpdateRunOutcome>;
  },
  m: M,
): UpdateEverythingResult {
  return {
    localVersion: input.localVersion,
    updatedServers: input.servers.filter(({ outcome }) => outcome.status === "updated").length,
    updatedProviders: countUpdatedProviders(input.providers),
    restarting: [],
    failures: [
      ...input.localFailures.map((failure) => m(msg`This app: ${{ failure }}`)),
      ...input.servers.flatMap(({ label, outcome }) =>
        outcome.status === "failed" ? [`${label}: ${outcome.message}`] : [],
      ),
      ...input.providers.flatMap((outcome) =>
        outcome.status === "updated" || outcome.status === "unverified" ? [] : [outcome.line],
      ),
    ],
    unverified: input.providers.flatMap((outcome) =>
      outcome.status === "unverified" ? [outcome.line] : [],
    ),
  };
}

export function getUpdateEverythingToastView(
  result: UpdateEverythingResult,
  appVersion: string,
  m: MessageResolver,
): {
  readonly type: "success" | "warning" | "error";
  readonly title: string;
  readonly description?: string;
} | null {
  const updated = updateTargetsSentence(
    "updated",
    {
      app: result.localVersion !== null && result.localVersion === appVersion,
      servers: result.updatedServers,
      providers: result.updatedProviders,
    },
    m,
  );
  const machines = formatConjunctionList(result.restarting, getLocale(), m);
  const restarting =
    result.restarting.length === 0
      ? []
      : [
          m(
            msg`${plural(
              { count: result.restarting.length },
              {
                one: part`${{ machines }} is still restarting.`,
                other: part`${{ machines }} are still restarting.`,
              },
            )}`,
          ),
        ];
  const unverified = result.unverified ?? [];
  if (result.failures.length === 0 && unverified.length > 0) {
    return {
      type: "warning",
      title: updated ?? m(msg("Update not verified")),
      description: [...unverified, ...restarting].join("\n"),
    };
  }
  if (result.failures.length === 0) {
    if (updated === null) return null;
    return {
      type: "success",
      title: updated,
      ...(restarting.length === 0 ? {} : { description: restarting.join("\n") }),
    };
  }
  return {
    type: "error",
    title: updated === null ? m(msg("Update failed")) : updated,
    description: [...result.failures, ...unverified, ...restarting].join("\n"),
  };
}

export interface UpdateEverythingPlan {
  readonly localVersion: string | null;
  /** Machines whose servers this app hosts; this app's update restarts them. */
  readonly localMachines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly servers: ReadonlyArray<
    Pick<ServerUpdateTarget, "environmentId" | "serverLabel" | "selfUpdate" | "targetVersion">
  >;
  readonly providerMachines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly candidates: ReadonlyArray<{
      readonly driver: ProviderDriverKind;
      readonly instanceId?: ProviderInstanceId;
    }>;
    readonly matchingInstanceIds?: ReadonlyArray<ProviderInstanceId>;
  }>;
  readonly skipped: ReadonlyArray<SkippedMachine>;
}

export interface UpdateEverythingRow {
  readonly environmentId: EnvironmentId | null;
  readonly label: string;
  readonly app: "this-app" | "server" | "desktop-app" | null;
  readonly skipped: string | null;
  readonly providers: ReadonlyArray<string>;
  readonly providerInstanceIds?: ReadonlyArray<ProviderInstanceId>;
}

/** "Update this app, 2 servers, and 3 providers" as one sentence per combination; null when nothing. */
function updateTargetsSentence(
  verb: "update" | "updated",
  targets: {
    readonly app: boolean;
    readonly servers: number;
    readonly providers: number;
    readonly providerMachines?: number;
  },
  resolve: MessageResolver,
): string | null {
  const { app, servers, providers } = targets;
  const update = verb === "update";
  if (app && servers > 0 && providers > 0) {
    return update
      ? resolve(
          msg`Update this app, ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )}, and ${plural(
            { providers },
            {
              one: part`${{ providers }} provider`,
              other: part`${{ providers }} providers`,
            },
          )}`,
        )
      : resolve(
          msg`Updated this app, ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )}, and ${plural(
            { providers },
            {
              one: part`${{ providers }} provider`,
              other: part`${{ providers }} providers`,
            },
          )}`,
        );
  }
  if (app && servers > 0) {
    return update
      ? resolve(
          msg`Update this app and ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )}`,
        )
      : resolve(
          msg`Updated this app and ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )}`,
        );
  }
  if (app && providers > 0) {
    return update
      ? resolve(
          msg`Update this app and ${plural(
            { providers },
            {
              one: part`${{ providers }} provider`,
              other: part`${{ providers }} providers`,
            },
          )}`,
        )
      : resolve(
          msg`Updated this app and ${plural(
            { providers },
            {
              one: part`${{ providers }} provider`,
              other: part`${{ providers }} providers`,
            },
          )}`,
        );
  }
  if (servers > 0 && providers > 0) {
    return update
      ? resolve(
          msg`Update ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )} and ${plural(
            { providers },
            {
              one: part`${{ providers }} provider`,
              other: part`${{ providers }} providers`,
            },
          )}`,
        )
      : resolve(
          msg`Updated ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )} and ${plural(
            { providers },
            {
              one: part`${{ providers }} provider`,
              other: part`${{ providers }} providers`,
            },
          )}`,
        );
  }
  if (app) return update ? resolve(msg("Update this app")) : resolve(msg("Updated this app"));
  if (servers > 0) {
    return update
      ? resolve(
          msg`Update ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )}`,
        )
      : resolve(
          msg`Updated ${plural(
            { servers },
            {
              one: part`${{ servers }} server`,
              other: part`${{ servers }} servers`,
            },
          )}`,
        );
  }
  if (providers > 0) {
    const machines = targets.providerMachines ?? 0;
    if (update && machines > 1) {
      return resolve(
        msg`Update ${plural(
          { providers },
          {
            one: part`${{ providers }} provider`,
            other: part`${{ providers }} providers`,
          },
        )} on ${plural(
          { machines },
          {
            one: part`${{ machines }} machine`,
            other: part`${{ machines }} machines`,
          },
        )}`,
      );
    }
    return update
      ? resolve(
          msg`Update ${plural(
            { providers },
            {
              one: part`${{ providers }} provider`,
              other: part`${{ providers }} providers`,
            },
          )}`,
        )
      : resolve(
          msg`Updated ${plural(
            { providers },
            {
              one: part`${{ providers }} provider`,
              other: part`${{ providers }} providers`,
            },
          )}`,
        );
  }
  return null;
}

/** One row per machine: this app's machines first, then servers, provider-only, and skipped. */
export function describeUpdateEverything(
  plan: UpdateEverythingPlan,
  resolve: MessageResolver = mSource,
): {
  readonly summary: string;
  readonly version: string | null;
  readonly providerCount: number;
  readonly rows: ReadonlyArray<UpdateEverythingRow>;
} {
  const rows = new Map<EnvironmentId | null, UpdateEverythingRow>();
  const update = (
    environmentId: EnvironmentId | null,
    label: string,
    change: Partial<UpdateEverythingRow>,
  ) => {
    const row = rows.get(environmentId) ?? {
      environmentId,
      label,
      app: null,
      skipped: null,
      providers: [],
    };
    rows.set(environmentId, { ...row, ...change });
  };
  if (plan.localVersion) {
    if (plan.localMachines.length === 0) {
      update(null, resolve(msg("This app")), { app: "this-app" });
    }
    for (const machine of plan.localMachines) {
      update(machine.environmentId, machine.label, { app: "this-app" });
    }
  }
  for (const server of plan.servers) {
    update(server.environmentId, server.serverLabel, {
      app: server.selfUpdate === "desktop-managed" ? "desktop-app" : "server",
    });
  }
  const drivers = new Set<ProviderDriverKind>();
  for (const machine of plan.providerMachines) {
    const providers = machine.candidates.map(({ driver }) => {
      drivers.add(driver);
      return PROVIDER_DISPLAY_NAMES[driver] ?? driver;
    });
    const providerInstanceIds = Array.from(
      new Set([
        ...(machine.matchingInstanceIds ?? []),
        ...machine.candidates.flatMap(({ instanceId }) =>
          instanceId === undefined ? [] : [instanceId],
        ),
      ]),
    );
    update(machine.environmentId, machine.label, {
      providers,
      ...(providerInstanceIds.length > 0 ? { providerInstanceIds } : {}),
    });
  }
  for (const machine of plan.skipped) {
    update(machine.environmentId, machine.label, { skipped: machine.reason });
  }

  const providerCount = drivers.size;
  const summary =
    updateTargetsSentence(
      "update",
      {
        app: Boolean(plan.localVersion),
        servers: plan.servers.length,
        providers: providerCount,
        providerMachines: plan.providerMachines.length,
      },
      resolve,
    ) ?? resolve(msg`Update ${{ items: "" }}`);

  return {
    summary,
    version:
      plan.localVersion ??
      plan.servers.find((server) => server.selfUpdate !== "desktop-managed")?.targetVersion ??
      null,
    providerCount,
    rows: Array.from(rows.values()),
  };
}
