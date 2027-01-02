import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import {
  discardRememberedPrimary,
  rememberedPrimaryAtStartup,
  rememberPrimary,
} from "../environments/primary/remembered";
import { appAtomRegistry } from "../rpc/atomRegistry";

export const primaryEnvironmentIdAtom = Atom.make((get) => {
  for (const [environmentId, entry] of get(environmentCatalog.catalogValueAtom).entries) {
    if (entry.target._tag === "PrimaryConnectionTarget") {
      return environmentId;
    }
  }
  return null;
}).pipe(Atom.withLabel("web-primary-environment-id"));

export const hostEnvironmentIdAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-host-environment-id"),
);

// This computer's environment: the primary, else a connection to the service sharing the app's T3 home.
export function createLocalEnvironmentIdAtom(input: {
  readonly primaryEnvironmentIdAtom: Atom.Atom<EnvironmentId | null>;
  readonly hostEnvironmentIdAtom: Atom.Atom<string | null>;
  readonly catalogValueAtom: Atom.Atom<{ readonly entries: ReadonlyMap<EnvironmentId, unknown> }>;
}) {
  return Atom.make((get) => {
    const primaryEnvironmentId = get(input.primaryEnvironmentIdAtom);
    if (primaryEnvironmentId !== null) return primaryEnvironmentId;
    const hostEnvironmentId = get(input.hostEnvironmentIdAtom);
    for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
      if (environmentId === hostEnvironmentId) return environmentId;
    }
    return null;
  }).pipe(Atom.withLabel("web-local-environment-id"));
}

export const localEnvironmentIdAtom = createLocalEnvironmentIdAtom({
  primaryEnvironmentIdAtom,
  hostEnvironmentIdAtom,
  catalogValueAtom: environmentCatalog.catalogValueAtom,
});

export function readHostEnvironmentId(): string | null {
  return appAtomRegistry.get(hostEnvironmentIdAtom);
}

export function startHostEnvironmentLookup(): void {
  void window.desktopBridge
    ?.getHostEnvironmentId?.()
    .then((environmentId) => appAtomRegistry.set(hostEnvironmentIdAtom, environmentId))
    .catch(() => {});
}

const primaryConnectionAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  const entry =
    environmentId === null
      ? undefined
      : get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  if (environmentId === null || entry === undefined) return null;
  const state = AsyncResult.getOrElse(get(environmentCatalog.stateAtom(environmentId)), () => null);
  return { environmentId, label: entry.target.label, state };
}).pipe(Atom.withLabel("web-primary-connection"));

/** Keeps what the next page opens with: see `rememberedPrimaryAtStartup`. */
export function startPrimaryMemory(): void {
  appAtomRegistry.subscribe(
    primaryConnectionAtom,
    (primary) => {
      if (primary === null || primary.state === null) return;
      const { environmentId, label, state } = primary;
      // A connection proves both the session and which install answers here.
      if (state.phase === "connected") rememberPrimary({ environmentId, label });
      else if (
        state.lastFailure?._tag === "ConnectionBlockedError" &&
        state.lastFailure.failureCause === "different_install" &&
        rememberedPrimaryAtStartup() !== null
      ) {
        discardRememberedPrimary();
      }
    },
    { immediate: true },
  );
}
