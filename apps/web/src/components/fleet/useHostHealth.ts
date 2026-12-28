import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { AuthDiagnosticsReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  HostHealthHistory,
  HostHealthRange,
  HostHealthSnapshot,
} from "@t3tools/contracts/hostHealth";
import type { LocalJobId, LocalJobLog, LocalJobQueueSnapshot } from "@t3tools/contracts/localJobs";
import * as DateTime from "effect/DateTime";
import { useMessages } from "gt-react";
import { useContext } from "react";

import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { useNowMinute } from "../../hooks/useNowMinute";

import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { peerLinkEnvironment, peerLinkListsAtom, usePeerLinkHosts } from "../../state/peerLinks";
import { type EnvironmentQueryView, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useHostCheck } from "./useHostCheck";
import { useStaleSample } from "./useStaleSample";
import { type FleetHost, fleetHosts } from "./fleetHosts";
import { type FleetLinkList, fleetNetwork } from "./fleetNetwork";

// Names only: listing links would probe every linked machine on each read.
const linkNamesAtom = environmentAtomList("fleet:link-names", (environmentId) =>
  peerLinkEnvironment.names({ environmentId, input: {} }),
);

/** Whether any connected environment serves host health, which is when Fleet is worth opening. */
export function useFleetAvailable(): boolean {
  const { environments } = useEnvironments();
  return environments.some(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.hostHealth === true,
  );
}

export function useFleetHosts(): ReadonlyArray<FleetHost> {
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const readable = useEnvironmentsWithScope(environments, AuthDiagnosticsReadScope);
  const direct = environments.map((environment) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    connected: environment.connection.phase === "connected",
    supportsHostHealth: environment.serverConfig?.environment.capabilities.hostHealth === true,
    canReadDiagnostics: readable.has(environment.environmentId),
  }));
  const sources = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.hostHealth === true &&
      offersLinkedEnvironments(environment.serverConfig) &&
      readable.has(environment.environmentId),
  );
  const names = useAtomValue(
    linkNamesAtom(environmentIdsKey(sources.map((source) => source.environmentId))),
  );
  return fleetHosts({
    primaryEnvironmentId,
    direct,
    linkSources: sources.map((source, index) => {
      const listed = names[index];
      return {
        environmentId: source.environmentId,
        label: source.label,
        links: listed?._tag === "Success" ? listed.value.links : [],
      };
    }),
  });
}

/** The host's latest sample: streamed from a direct connection, re-read through a link. */
export function useHostHealthSnapshot(
  host: FleetHost,
): EnvironmentQueryView<HostHealthSnapshot> & { stale: boolean; problem: string | null } {
  const resolve = useMessages();
  const live = host.availability === "live";
  const direct = useEnvironmentQuery(
    live && host.viaEnvironmentId === null
      ? serverEnvironment.hostHealthLive({ environmentId: host.environmentId, input: {} })
      : null,
    resolve,
  );
  const linked = useEnvironmentQuery(
    live && host.viaEnvironmentId !== null
      ? peerLinkEnvironment.hostHealth({
          environmentId: host.viaEnvironmentId,
          input: { environmentId: host.environmentId },
        })
      : null,
    resolve,
  );
  const result = host.viaEnvironmentId === null ? direct : linked;
  const data = result.error === null && live ? result.data : null;
  const stale = useStaleSample(host, data);
  const problem = useHostCheck(host, data !== null && !stale, stale || result.error !== null);
  return { ...result, data, stale, problem };
}

export function useHostHealthHistory(
  host: FleetHost | null,
  range: HostHealthRange,
): EnvironmentQueryView<HostHealthHistory> {
  const resolve = useMessages();
  const live = host !== null && host.availability === "live";
  const direct = useEnvironmentQuery(
    live && host.viaEnvironmentId === null
      ? serverEnvironment.hostHealthHistory({
          environmentId: host.environmentId,
          input: { range },
        })
      : null,
    resolve,
  );
  const linked = useEnvironmentQuery(
    live && host.viaEnvironmentId !== null
      ? peerLinkEnvironment.hostHealthHistory({
          environmentId: host.viaEnvironmentId,
          input: { environmentId: host.environmentId, range },
        })
      : null,
    resolve,
  );
  return host?.viaEnvironmentId === null ? direct : linked;
}

/** Whether the host runs a local job queue: its own capability, or a link that read one. */
function useLocalJobsReadable(host: FleetHost | null): boolean {
  const { environments } = useEnvironments();
  const readable = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  if (host === null || host.availability !== "live") return false;
  // A linked host is read through the server that holds the link, which must know the route.
  const reader = host.viaEnvironmentId ?? host.environmentId;
  return (
    readable.has(reader) &&
    environments.some(
      (environment) =>
        environment.environmentId === reader &&
        environment.serverConfig?.environment.capabilities.localJobs === true,
    )
  );
}

/** The host's job queue: streamed from a direct connection, re-read through a link. */
export function useLocalJobs(host: FleetHost | null): EnvironmentQueryView<LocalJobQueueSnapshot> {
  const resolve = useMessages();
  const readable = useLocalJobsReadable(host);
  const direct = useEnvironmentQuery(
    readable && host !== null && host.viaEnvironmentId === null
      ? serverEnvironment.localJobsLive({ environmentId: host.environmentId, input: {} })
      : null,
    resolve,
  );
  const linked = useEnvironmentQuery(
    readable && host !== null && host.viaEnvironmentId !== null
      ? peerLinkEnvironment.localJobs({
          environmentId: host.viaEnvironmentId,
          input: { environmentId: host.environmentId },
        })
      : null,
    resolve,
  );
  return host?.viaEnvironmentId === null ? direct : linked;
}

export function useLocalJobLog(
  host: FleetHost,
  jobId: LocalJobId | null,
  finished: boolean,
): EnvironmentQueryView<LocalJobLog> {
  const resolve = useMessages();
  const directLog = finished
    ? serverEnvironment.finishedLocalJobLog
    : serverEnvironment.localJobLog;
  const linkedLog = finished
    ? peerLinkEnvironment.finishedLocalJobLog
    : peerLinkEnvironment.localJobLog;
  const direct = useEnvironmentQuery(
    jobId !== null && host.viaEnvironmentId === null
      ? directLog({ environmentId: host.environmentId, input: { jobId } })
      : null,
    resolve,
  );
  const linked = useEnvironmentQuery(
    jobId !== null && host.viaEnvironmentId !== null
      ? linkedLog({
          environmentId: host.viaEnvironmentId,
          input: { environmentId: host.environmentId, jobId },
        })
      : null,
    resolve,
  );
  return host.viaEnvironmentId === null ? direct : linked;
}

/**
 * The links between the machines, with their health. Listing probes every linked machine, so it
 * is read when the view opens or comes back into sight, never on a timer: the Settings map's rule.
 */
export function useFleetNetwork(hosts: ReadonlyArray<FleetHost>) {
  const sources = usePeerLinkHosts();
  const nowMinute = useNowMinute();
  const key = environmentIdsKey(sources.map((source) => source.environmentId));
  const lists = useAtomValue(peerLinkListsAtom(key));
  const registry = useContext(RegistryContext);
  useLiveRefresh(
    () => {
      for (const source of sources) {
        const list = peerLinkEnvironment.list({ environmentId: source.environmentId, input: {} });
        if (!registry.get(list).waiting) registry.refresh(list);
      }
    },
    { key: `fleet:links:${key}`, intervalMs: null, refreshOnShow: true },
  );
  return fleetNetwork({
    hosts,
    lists: new Map(
      sources.map((source, index): [EnvironmentId, FleetLinkList] => {
        const list = lists[index];
        return [
          source.environmentId,
          list?._tag === "Success"
            ? { state: "loaded", links: list.value.links }
            : list?._tag === "Failure"
              ? { state: "error" }
              : { state: "loading" },
        ];
      }),
    ),
    now: DateTime.makeUnsafe(nowMinute),
  });
}
