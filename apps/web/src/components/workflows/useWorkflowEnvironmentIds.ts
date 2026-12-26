import { useAtomValue } from "@effect/atom-react";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { leftOutEnvironmentIds } from "@t3tools/client-runtime/state/workspace";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages } from "gt-react";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  environmentPresentations,
  environmentSummaries,
  environmentUnreachableAtom,
} from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { expectsPrimaryEnvironment } from "../../state/shell";
import { environmentStarting } from "./workflowsStartup.logic";
import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { isolateDirection } from "../../textDirection";
import type { WorkflowServer } from "./workflowInbox.logic";

const workflowEnvironmentIdsAtom = Atom.make((get) => {
  const connectedIds = get(environmentSummaries.connectedEnvironmentIdsAtom);
  const configs = get(environmentPresentations.serverConfigsAtom);
  return connectedIds.filter((id) => configs.get(id)?.settings.workflowsEnabled === true);
});

const knownWorkflowEnvironmentIdsAtom = Atom.make((get) => {
  const configs = get(environmentPresentations.serverConfigsAtom);
  return Array.from(enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))).filter(
    (id) => configs.get(id)?.settings.workflowsEnabled === true,
  );
});

const environmentStartingAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    return environmentStarting({
      phase: presentation?.connection.phase ?? null,
      unreachable: get(environmentUnreachableAtom(environmentId)),
      hasServerConfig: presentation?.serverConfig != null,
      // Counted from when this page first reads it, which is as long as an open editor has been up.
      connectedBefore: get(environmentCatalog.sessionGenerationAtom(environmentId)) > 0,
    });
  }),
);

const workflowsStartingAtom = Atom.family((asked: EnvironmentId | null) =>
  Atom.make((get) => {
    if (asked !== null) return get(environmentStartingAtom(asked));
    if (get(workflowEnvironmentIdsAtom).length > 0) return false;
    const catalog = get(environmentCatalog.catalogValueAtom);
    if (!catalog.isReady) return true;
    if (expectsPrimaryEnvironment() && get(primaryEnvironmentIdAtom) === null) return true;
    return Array.from(enabledEnvironmentIds(catalog)).some((id) =>
      get(environmentStartingAtom(id)),
    );
  }),
);

/**
 * The servers whose runs are listed together. One that is away stays among them, unless it is known
 * to have workflows off, so its runs do not vanish without a word.
 */
const workflowServersAtom = Atom.make((get) => {
  const configs = get(environmentPresentations.serverConfigsAtom);
  const enabled = enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom));
  const connected = get(environmentSummaries.connectedEnvironmentIdsAtom);
  const ids = Array.from(enabled).filter(
    (id) => configs.get(id) === undefined || configs.get(id)?.settings.workflowsEnabled === true,
  );
  // A laptop that is often off is away at once: nothing waits for it to come up.
  const leftOut = leftOutEnvironmentIds(
    get(environmentSummaries.environmentsAtom).filter(({ environmentId }) =>
      ids.includes(environmentId),
    ),
  );
  return get(serverEnvironment.workflowsLiveAcross(JSON.stringify(ids))).map(
    ({ environmentId, result }) => ({
      environmentId,
      result,
      connected: connected.includes(environmentId),
      starting: !leftOut.has(environmentId) && get(environmentStartingAtom(environmentId)),
    }),
  );
});
const noWorkflowServersAtom = Atom.make<Atom.Type<typeof workflowServersAtom>>([]);

/** None are read, and no run reaches the caller, unless `shown`. */
export function useWorkflowServers(shown: boolean): ReadonlyArray<WorkflowServer> {
  const servers = useAtomValue(shown ? workflowServersAtom : noWorkflowServersAtom);
  const environments = useEnvironmentIdentities();
  const m = useMessages();
  const labels = new Map(environments.map(({ environmentId, label }) => [environmentId, label]));
  return servers.map(({ environmentId, result, connected, starting }) => {
    const snapshot = AsyncResult.getOrElse(result, () => null);
    const failed = connected && result._tag === "Failure";
    return {
      environmentId,
      label: labels.get(environmentId) ?? environmentId,
      snapshot,
      status: starting
        ? "loading"
        : !connected
          ? "away"
          : failed
            ? "failed"
            : snapshot === null
              ? "loading"
              : "ready",
      error: failed ? formatEnvironmentQueryError(result.cause, m) : null,
    };
  });
}

/** The connected environments whose server has workflows turned on in Labs. */
export function useWorkflowEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return useAtomValue(workflowEnvironmentIdsAtom);
}

/** The servers known to have workflows on, also while their connection is down. */
export function useKnownWorkflowEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return useAtomValue(knownWorkflowEnvironmentIdsAtom);
}

/**
 * Whether the app is still starting up for `asked`, or with none asked for any environment that
 * could have workflows: until then the page cannot say one is away or has workflows off.
 */
export function useWorkflowsStarting(asked: EnvironmentId | null): boolean {
  return useAtomValue(workflowsStartingAtom(asked));
}

/** The server `env` in the address names, or the default one, and why it cannot be read if so. */
export function useWorkflowsEnvironment(env: string | undefined) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const workflowIds = useWorkflowEnvironmentIds();
  // Only servers with workflows on in Labs can be picked; a connected one with them off says so.
  const connected = environments.filter((environment) =>
    workflowIds.includes(environment.environmentId),
  );
  const asked = env === undefined ? null : EnvironmentId.make(env);
  const starting = useWorkflowsStarting(asked);
  const turnedOff =
    !starting &&
    (asked === null
      ? workflowIds.length === 0 && connectedIds.length > 0
      : connectedIds.includes(asked) && !workflowIds.includes(asked));
  // An environment the address names is kept while it is away: its run and file mean nothing on
  // another server.
  const environmentId =
    asked !== null
      ? (connected.find((environment) => environment.environmentId === asked)?.environmentId ??
        null)
      : (connected.find((environment) => environment.environmentId === primaryEnvironmentId)
          ?.environmentId ??
        connected[0]?.environmentId ??
        null);
  const label =
    environments.find((environment) => environment.environmentId === (environmentId ?? asked))
      ?.label ??
    environmentId ??
    asked;
  /** The name of the asked server while it is not connected. */
  const away =
    asked !== null && environmentId === null && !turnedOff && !starting && label !== null
      ? isolateDirection(label)
      : null;
  return {
    connected,
    asked,
    /** The address names a server this app does not list, such as one since removed. */
    unknown:
      asked !== null &&
      !starting &&
      !environments.some((environment) => environment.environmentId === asked),
    environmentId,
    starting,
    turnedOff,
    away,
    label,
    severalServers: environments.length > 1,
  };
}

export function readWorkflowEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return appAtomRegistry.get(workflowEnvironmentIdsAtom);
}
