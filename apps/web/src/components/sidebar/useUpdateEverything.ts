import { getMessages, useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { connectionErrorText } from "@t3tools/client-runtime/connection";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { APP_VERSION } from "~/branding";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isElectron } from "~/env";
import {
  useEnvironments,
  readEnvironmentProviders,
  useEnvironmentProviders,
} from "~/state/environments";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { environmentUpdateStatesAtom, serverEnvironment } from "~/state/server";
import { environmentSessionStatesAtom } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { getProviderUpdateRunOutcome } from "@t3tools/client-runtime/provider-update-all";
import { useProviderUpdates, useUncheckedProvidersNote } from "../ProviderUpdatesAction";
import { canUpdateServer, type ServerUpdateOutcome, useServerUpdate } from "../ServerUpdateAction";
import {
  type ChannelSwitchRelease,
  closeFinishedUpdateRun,
  collectChannelSwitchTargets,
  collectRestartingMachines,
  collectServerUpdateTargets,
  collectUpdateEverythingResult,
  describeUpdateEverything,
  runUpdateEverything,
  type UpdateRunMachine,
  activeProviderUpdateReason,
} from "./updateEverything.logic";
import {
  beginUpdateRun,
  clearSavedUpdateEverythingResult,
  saveUpdateEverythingResult,
  setUpdateEverythingRun,
  settleUpdateRunMachine,
  showUpdateEverythingResult,
  waitForServerUpdateHandoff,
  waitForUpdateRestart,
  finishUpdateRunProviders,
} from "./updateEverythingRun";

const UPDATE_RESTART_DELAY_MS = 5_000;

/** Servers this desktop app runs; they update with it. */
export function isHostedByThisApp(
  environment: ReturnType<typeof useEnvironments>["environments"][number],
) {
  return (
    isElectron &&
    (environment.entry.target._tag === "PrimaryConnectionTarget" ||
      isDesktopLocalConnectionTarget(environment.entry.target))
  );
}

export type ReportLocalUpdateError = (title: string, description: string) => void;

/** `channelSwitch` makes the run move the fleet to that release's track instead of updating it.
 * `releaseVersion` is a newer published release; servers, this page's own included, update to it. */
export function useUpdateEverything(
  localUpdateVersion: string | null,
  channelSwitch?: ChannelSwitchRelease,
  releaseVersion?: string | null,
) {
  const targetVersion = localUpdateVersion ?? releaseVersion ?? APP_VERSION;
  const { environments } = useEnvironments();
  const resolve = useMessages();
  const environmentIds = environmentIdsKey(environments.map(({ environmentId }) => environmentId));
  const sessionStates = useAtomValue(environmentSessionStatesAtom(environmentIds));
  const updateStates = useAtomValue(environmentUpdateStatesAtom(environmentIds));
  const providersByEnvironment = useEnvironmentProviders();
  const machines = environments.map((environment, index) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    serverConfig: environment.serverConfig,
    connected: environment.connection.phase === "connected",
    connectionError: connectionErrorText(environment.connection, resolve),
    turnedOff: !environment.entry.enabled,
    hostedByThisApp: isHostedByThisApp(environment),
    activeProviderUpdate: activeProviderUpdateReason(
      providersByEnvironment.get(environment.environmentId),
      resolve,
    ),
    canMaintain: canUpdateServer(sessionStates[index]!),
    updateState: updateStates[index]!,
  }));
  const {
    targets: servers,
    skipped,
    hasRefusal,
  } = channelSwitch
    ? { ...collectChannelSwitchTargets(machines, channelSwitch, resolve), hasRefusal: false }
    : collectServerUpdateTargets(machines, targetVersion, resolve);
  // Track-only hosts save a setting and restart nothing, so they are neither listed nor counted.
  const moving = servers.filter((server) => server.trackOnly !== true);
  const restarts = collectRestartingMachines(machines, moving, localUpdateVersion !== null);
  const providerUpdates = useProviderUpdates();
  // A track switch moves app and servers only; provider updates stay a separate choice.
  const providers = channelSwitch ? [] : providerUpdates.machines;
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, { reportFailure: false });
  const uncheckedProvidersNote = useUncheckedProvidersNote();
  const updateServer = useServerUpdate();
  const stageServerUpdate = useAtomCommand(serverEnvironment.stageServerUpdate, {
    reportFailure: false,
  });

  const checkIdle = useAtomCommand(serverEnvironment.checkUpdateIdle, { reportFailure: false });
  const selected = new Set([...servers, ...providers].map(({ environmentId }) => environmentId));
  const idleVersions = new Map(
    machines.flatMap(({ environmentId, serverConfig, canMaintain }) =>
      selected.has(environmentId) &&
      canMaintain &&
      serverConfig?.environment.capabilities.serverUpdateWhenIdle
        ? [[environmentId, serverConfig.environment.serverVersion] as const]
        : [],
    ),
  );
  const canWaitForIdle =
    selected.size > 0 &&
    selected.size === idleVersions.size &&
    servers.every((server) => server.selfUpdate === "boot-service");

  const view = describeUpdateEverything(
    {
      localVersion: localUpdateVersion,
      localMachines: machines.filter((machine) => machine.hostedByThisApp),
      servers: moving,
      skipped,
      providerMachines: providers.map((machine) => {
        const updatingDrivers = new Set(machine.candidates.map(({ driver }) => driver));
        const allProviders = providersByEnvironment.get(machine.environmentId) ?? [];
        const matchingInstanceIds = Array.from(
          new Set([
            ...machine.candidates.map(({ instanceId }) => instanceId),
            ...allProviders
              .filter((provider) => updatingDrivers.has(provider.driver))
              .map((provider) => provider.instanceId),
          ]),
        );
        return { ...machine, matchingInstanceIds };
      }),
    },
    resolve,
  );

  return {
    canWaitForIdle,
    hasUpdates: servers.length > 0 || providers.length > 0,
    hasRefusedServer: hasRefusal,
    machines,
    ...view,
    restarts,
    uncheckedProvidersNote: channelSwitch ? null : uncheckedProvidersNote,
    run: async ({
      whenIdle = false,
      downloadLocal,
      resolveInstallVersion,
      installLocal,
    }: {
      whenIdle?: boolean;
      downloadLocal?: (reportError: ReportLocalUpdateError) => Promise<string | null>;
      resolveInstallVersion?: (reportError: ReportLocalUpdateError) => Promise<string | null>;
      installLocal?: (reportError: ReportLocalUpdateError, version: string) => Promise<boolean>;
    }) => {
      if (whenIdle && !canWaitForIdle) return;
      const localFailures: Array<string> = [];
      const reportLocalError: ReportLocalUpdateError = (title, description) => {
        localFailures.push(`${title}: ${description}`);
      };
      const startedAt = Date.now();
      const machinesById = new Map<UpdateRunMachine["environmentId"], UpdateRunMachine>();
      for (const machine of providers) {
        machinesById.set(machine.environmentId, {
          environmentId: machine.environmentId,
          label: machine.label,
          providers: machine.candidates.map(({ driver, instanceId }) => ({ driver, instanceId })),
          server: null,
          handedOffVersion: null,
          startedAt,
          result: null,
          failure: null,
          providerFailure: null,
        });
      }
      for (const server of servers) {
        const existing = machinesById.get(server.environmentId);
        machinesById.set(server.environmentId, {
          environmentId: server.environmentId,
          label: server.serverLabel,
          providers: existing?.providers ?? [],
          server: whenIdle
            ? { ...server, idleFromVersion: idleVersions.get(server.environmentId)! }
            : server,
          handedOffVersion: null,
          startedAt,
          result: null,
          failure: null,
          providerFailure: null,
        });
      }
      const localVersion = installLocal ? localUpdateVersion : null;
      const targets = Array.from(machinesById.values());
      const started = await beginUpdateRun(
        {
          ...(channelSwitch ? { trackSwitch: true } : {}),
          localVersion,
          phase: "updating",
          restartAt: null,
          machines: targets,
        },
        whenIdle
          ? async (environmentId, signal) => {
              const result = await checkIdle({ environmentId, input: {} }, { signal });
              if (
                result._tag === "Failure" ||
                result.value.serverVersion !== idleVersions.get(environmentId)
              )
                return null;
              return result.value.idle;
            }
          : undefined,
        (environmentId) => {
          const live = appAtomRegistry.get(
            environmentPresentations.presentationAtom(environmentId),
          );
          const environment = live?.serverConfig?.environment;
          return (
            live?.connection.phase === "connected" &&
            environment?.capabilities.serverUpdateWhenIdle === true &&
            environment.serverVersion === idleVersions.get(environmentId) &&
            appAtomRegistry.get(serverEnvironment.updateStateAtom(environmentId)).status !==
              "running"
          );
        },
      );
      if (!started) return;

      const finishedServers: Array<{ label: string; outcome: ServerUpdateOutcome }> = [];
      // Each request answers with the whole provider list as of its end.
      const settledProviders = new Map<EnvironmentId, ReadonlyArray<ServerProvider>>();
      try {
        const outcome = await runUpdateEverything({
          machines: targets,
          prepareLocal: () =>
            downloadLocal ? downloadLocal(reportLocalError) : Promise.resolve(localVersion),
          updateProvider: async ({ environmentId, label }, { driver, instanceId }) => {
            const result = await updateProvider({
              environmentId,
              input: { provider: driver, instanceId },
            });
            if (result._tag === "Success") {
              settledProviders.set(environmentId, [
                ...(settledProviders.get(environmentId) ?? []),
                ...result.value.providers,
              ]);
            }
            return getProviderUpdateRunOutcome(
              { environmentId, machineLabel: label, driver, instanceId, result },
              resolve,
            );
          },
          activeProviderUpdate: (id) =>
            activeProviderUpdateReason(
              readEnvironmentProviders(id),
              resolve,
              settledProviders.get(id),
            ),
          providersFinished: finishUpdateRunProviders,
          ...(providers.length > 0
            ? {
                stageServers: () =>
                  new Map(
                    servers
                      .filter(
                        (server) =>
                          machines.find((machine) => machine.environmentId === server.environmentId)
                            ?.serverConfig?.environment.capabilities.serverUpdateStaging === true,
                      )
                      .map((server) => [
                        server.environmentId,
                        stageServerUpdate({
                          environmentId: server.environmentId,
                          input: { targetVersion: server.targetVersion, stageOnly: true },
                        }),
                      ]),
                  ),
              }
            : {}),
          waitForHandoff: waitForServerUpdateHandoff,
          updateServer: async (server, providerFailure) => {
            const outcome = await updateServer(server, { quiet: true });
            settleUpdateRunMachine(
              server.environmentId,
              outcome.status === "failed" ? outcome.message : providerFailure,
              {
                serverUpdated: outcome.status !== "failed",
                providerFailure,
              },
            );
            const finished = { label: server.serverLabel, outcome };
            finishedServers.push(finished);
            return finished;
          },
        });
        const result = (finished: ReadonlyArray<{ label: string; outcome: ServerUpdateOutcome }>) =>
          collectUpdateEverythingResult(
            {
              localVersion: null,
              localFailures,
              servers: finished,
              providers: outcome.providers,
            },
            resolve,
          );
        if (
          outcome.localVersion !== null &&
          installLocal &&
          (await waitForUpdateRestart(UPDATE_RESTART_DELAY_MS))
        ) {
          setUpdateEverythingRun((run) => run && { ...run, phase: "installing", restartAt: null });
          const version = resolveInstallVersion
            ? await resolveInstallVersion(reportLocalError)
            : outcome.localVersion;
          if (version !== null) {
            saveUpdateEverythingResult({ ...result(finishedServers), localVersion: version });
            if (await installLocal(reportLocalError, version)) return;
            clearSavedUpdateEverythingResult();
          }
        }
        setUpdateEverythingRun(
          (run) =>
            run &&
            closeFinishedUpdateRun({
              ...run,
              phase: "updating",
              restartAt: null,
              localVersion: null,
            }),
        );
        showUpdateEverythingResult(result(await Promise.all(outcome.servers)), await getMessages());
      } catch (error) {
        setUpdateEverythingRun(() => null);
        throw error;
      }
    },
  };
}
