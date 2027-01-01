import {
  isLocalLoopbackHost,
  isSharedAddressSpaceHost,
  isTailnetHost,
} from "@t3tools/shared/hostClassification";
import { parseUrl, readPlainHttpUrl } from "@t3tools/shared/url";
import * as Option from "effect/Option";

import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import {
  BearerConnectionTarget,
  type ConnectionTarget,
  type PreparedConnection,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
} from "./model.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export type ConnectionRouteKind = "relay" | "loopback" | "tailnet" | "vpn" | "public";

export const RELAY_ROUTE_ID = "relay";

export function connectionRouteId(target: ConnectionTarget): string {
  switch (target._tag) {
    case "PrimaryConnectionTarget":
      return "primary";
    case "RelayConnectionTarget":
      return RELAY_ROUTE_ID;
    case "BearerConnectionTarget":
      return target.connectionId;
  }
}

export function connectionRoutes(entry: ConnectionCatalogEntry): ReadonlyArray<ConnectionRoute> {
  return [{ target: entry.target, profile: entry.profile }, ...(entry.alternateRoutes ?? [])];
}

export function entryWithRoutes(
  entry: ConnectionCatalogEntry,
  routes: ReadonlyArray<ConnectionRoute>,
): ConnectionCatalogEntry {
  const [first, ...rest] = routes;
  if (first === undefined) {
    throw new Error("A saved environment needs at least one route.");
  }
  const { alternateRoutes: _previous, ...base } = entry;
  return {
    ...base,
    target: first.target,
    profile: first.profile,
    ...(rest.length === 0 ? {} : { alternateRoutes: rest }),
  };
}

export function routeEntry(
  entry: ConnectionCatalogEntry,
  route: ConnectionRoute,
): ConnectionCatalogEntry {
  return entryWithRoutes(entry, [route]);
}

function targetWithLabel(target: ConnectionTarget, label: string): ConnectionTarget {
  switch (target._tag) {
    case "PrimaryConnectionTarget":
      return new PrimaryConnectionTarget({ ...target, label });
    case "BearerConnectionTarget":
      return new BearerConnectionTarget({ ...target, label });
    case "RelayConnectionTarget":
      return new RelayConnectionTarget({ ...target, label });
  }
}

/** Every route of an environment shows the name its server reports; null when all already do. */
export function routesWithLabel(
  routes: ReadonlyArray<ConnectionRoute>,
  label: string,
): ReadonlyArray<ConnectionRoute> | null {
  if (routes.every(({ target }) => target.label === label)) return null;
  return routes.map((route) => ({ ...route, target: targetWithLabel(route.target, label) }));
}

export function entryWithLabel(
  entry: ConnectionCatalogEntry,
  label: string,
): ConnectionCatalogEntry {
  const routes = routesWithLabel(connectionRoutes(entry), label);
  return routes === null ? entry : entryWithRoutes(entry, routes);
}

export function routeHttpBaseUrl(route: ConnectionRoute): string | null {
  if (route.target._tag === "PrimaryConnectionTarget") return route.target.httpBaseUrl;
  const profile = Option.getOrNull(route.profile);
  return profile?._tag === "BearerConnectionProfile" ? profile.httpBaseUrl : null;
}

const hostnameOf = (httpBaseUrl: string): string =>
  readPlainHttpUrl(httpBaseUrl)?.hostname ?? new URL(httpBaseUrl).hostname;

function routeHostname(route: ConnectionRoute): string | null {
  const httpBaseUrl = routeHttpBaseUrl(route);
  if (httpBaseUrl === null) return null;
  try {
    return hostnameOf(httpBaseUrl);
  } catch {
    return null;
  }
}

export function directAddressKind(hostname: string, tailscale = false) {
  if (isLocalLoopbackHost(hostname)) return "loopback";
  if (tailscale || isTailnetHost(hostname)) return "tailnet";
  return isSharedAddressSpaceHost(hostname) ? "vpn" : "public";
}

export function connectionRouteKind(route: ConnectionRoute): ConnectionRouteKind {
  switch (route.target._tag) {
    case "RelayConnectionTarget":
      return "relay";
    case "PrimaryConnectionTarget":
    case "BearerConnectionTarget": {
      const hostname = routeHostname(route);
      if (hostname === null) return "public";
      const profile = Option.getOrNull(route.profile);
      return directAddressKind(
        hostname,
        profile?._tag === "BearerConnectionProfile" && profile.network === "tailscale",
      );
    }
  }
}

/**
 * Whether the route's address reaches the same machine on every network: TLS
 * proves who answers, and loopback cannot move.
 */
export function routeKeepsItsHost(route: ConnectionRoute): boolean {
  if (routeHttpBaseUrl(route)?.startsWith("https:") === true) return true;
  return connectionRouteKind(route) === "loopback";
}

/**
 * Remote access is loopback or HTTPS (Tailscale Serve) only. Plain-http addresses on a LAN or
 * tailnet IP, and SSH forwards, are no longer supported; routes saved for them are dropped.
 */
export function isSupportedAddress(httpBaseUrl: string): boolean {
  try {
    const url = new URL(httpBaseUrl);
    return (
      url.protocol === "https:" || (url.protocol === "http:" && isLocalLoopbackHost(url.hostname))
    );
  } catch {
    return false;
  }
}

/**
 * Whether uploads reach the server with no relay, tunnel, or forward between. Only then may a
 * file pass the usual size cap, and the server checks the same from its side.
 *
 * `tailscalePeer` is the server's word that this socket's peer has a Tailscale address. A name
 * alone cannot show that: a short MagicDNS name such as `desk` can also resolve on the LAN.
 */
export function isDirectUploadConnection(
  connection: Pick<PreparedConnection, "target" | "httpBaseUrl"> | null,
  tailscalePeer = false,
): boolean {
  const tag = connection?.target._tag;
  if (tag !== "PrimaryConnectionTarget" && tag !== "BearerConnectionTarget") return false;
  try {
    const kind = directAddressKind(hostnameOf(connection!.httpBaseUrl), tailscalePeer);
    return kind === "loopback" || kind === "tailnet" || kind === "vpn";
  } catch {
    return false;
  }
}

/** The kind of route that holds uploads to the usual size cap; null when direct or not connected. */
export type IndirectUploadRoute = "t3-connect" | "other";

export function indirectUploadRoute(
  connection: Pick<PreparedConnection, "target" | "httpBaseUrl"> | null,
  tailscalePeer = false,
): IndirectUploadRoute | null {
  if (connection === null || isDirectUploadConnection(connection, tailscalePeer)) return null;
  return connection.target._tag === "RelayConnectionTarget" ? "t3-connect" : "other";
}

/** A loopback host answers within a few seconds or is not there. */
export function isNearbyAddress(httpBaseUrl: string): boolean {
  try {
    return isLocalLoopbackHost(hostnameOf(httpBaseUrl));
  } catch {
    return false;
  }
}

const ROUTE_KIND_RANK: Record<ConnectionRouteKind, number> = {
  loopback: 0,
  tailnet: 1,
  vpn: 1,
  public: 2,
  relay: 3,
};

export function insertRoute(
  routes: ReadonlyArray<ConnectionRoute>,
  route: ConnectionRoute,
  { aheadOfSameKind = false }: { readonly aheadOfSameKind?: boolean } = {},
): ReadonlyArray<ConnectionRoute> {
  const kind = connectionRouteKind(route);
  const rank = ROUTE_KIND_RANK[kind];
  const index = routes.findIndex((existing) => {
    const existingKind = connectionRouteKind(existing);
    return ROUTE_KIND_RANK[existingKind] > rank || (aheadOfSameKind && existingKind === kind);
  });
  return index === -1
    ? [...routes, route]
    : [...routes.slice(0, index), route, ...routes.slice(index)];
}

export function upsertRoute(
  routes: ReadonlyArray<ConnectionRoute>,
  route: ConnectionRoute,
): ReadonlyArray<ConnectionRoute> {
  const id = connectionRouteId(route.target);
  return routes.some((existing) => connectionRouteId(existing.target) === id)
    ? routes.map((existing) => (connectionRouteId(existing.target) === id ? route : existing))
    : // A route paired at a new address, such as localhost beside a saved
      // 127.0.0.1, goes first among its kind so its fresh credential connects.
      insertRoute(routes, route, { aheadOfSameKind: true });
}

export function findRouteToSameAddress(
  routes: ReadonlyArray<ConnectionRoute>,
  route: ConnectionRoute,
): ConnectionRoute | undefined {
  const key = routeAddressKey(route);
  return key === null ? undefined : routes.find((existing) => routeAddressKey(existing) === key);
}

function routeAddressKey(route: ConnectionRoute): string | null {
  const profile = Option.getOrNull(route.profile);
  switch (profile?._tag) {
    case "BearerConnectionProfile":
      return `bearer:${profile.httpBaseUrl.replace(/\/+$/, "")}`;
    default:
      return null;
  }
}

export const T3_CONNECT_NAME = "T3 Connect";

/** What a direct address is called; a public one by its hostname. */
export function addressLabelText(
  kind: ReturnType<typeof directAddressKind>,
  httpBaseUrl: string | null,
  resolve: M = mSource,
): string {
  switch (kind) {
    case "loopback":
      return resolve(msg("This device"));
    case "tailnet":
      return resolve(msg("Tailscale HTTPS"));
    case "vpn":
      return "VPN";
    case "public":
      return (
        (httpBaseUrl === null ? null : (parseUrl(httpBaseUrl)?.hostname ?? null)) ??
        resolve(msg("Remote link"))
      );
  }
}

/** @public */
export function connectionRouteLabelText(route: ConnectionRoute, resolve: M = mSource): string {
  const kind = connectionRouteKind(route);
  switch (kind) {
    case "relay":
      return T3_CONNECT_NAME;
    default:
      return addressLabelText(kind, routeHttpBaseUrl(route), resolve);
  }
}

export function connectionRouteAddress(route: ConnectionRoute): string | null {
  return routeHttpBaseUrl(route);
}

/** Learned routes alone must not make relay environments manually retryable. */
export const hasSavedBearerRoute = (entry: ConnectionCatalogEntry) =>
  connectionRoutes(entry).some((r) => !isLearned(r) && r.target._tag === "BearerConnectionTarget");

export function hasRelayRoute(
  entry: Pick<ConnectionCatalogEntry, "target" | "alternateRoutes">,
): boolean {
  return [entry.target, ...(entry.alternateRoutes ?? []).map((route) => route.target)].some(
    (target) => target._tag === "RelayConnectionTarget",
  );
}

export function mergeLearnedRoutes(input: {
  readonly entry: ConnectionCatalogEntry;
  readonly activeRoute: ConnectionRoute;
  readonly reported: ReadonlyArray<ReportedEndpoint>;
}): ReadonlyArray<ConnectionRoute> | null {
  const { entry } = input;
  const active = input.activeRoute.target;
  const saved = connectionRoutes(entry);
  if (active._tag !== "RelayConnectionTarget" && active._tag !== "BearerConnectionTarget") {
    return null;
  }
  const activeProfile = Option.getOrNull(input.activeRoute.profile);
  const authorization =
    active._tag === "RelayConnectionTarget" ||
    (activeProfile?._tag === "BearerConnectionProfile" &&
      activeProfile.authorization === "t3-connect")
      ? ("t3-connect" as const)
      : undefined;
  const sharedCredential =
    authorization === undefined && active._tag === "BearerConnectionTarget"
      ? credentialConnectionId(active.connectionId)
      : undefined;
  const reported = new Map<string, URL>();
  const tailscaleOrigins = new Set<string>();
  for (const endpoint of input.reported) {
    let url: URL;
    try {
      url = new URL(endpoint.httpBaseUrl);
    } catch {
      continue;
    }
    // Older servers also report plain-http LAN and tailnet addresses, which are not supported.
    if (url.protocol !== "https:") continue;
    reported.set(url.origin, url);
    if (endpoint.kind === "tailnet") tailscaleOrigins.add(url.origin);
  }
  const normalized = (url: string) => url.replace(/\/+$/, "");
  const known = new Set(
    saved.flatMap((route) => {
      const url = routeHttpBaseUrl(route);
      return url === null || isLearned(route) ? [] : [normalized(url)];
    }),
  );
  const kept = saved.flatMap((route): ReadonlyArray<ConnectionRoute> => {
    const url = routeHttpBaseUrl(route);
    if (!isLearned(route)) {
      return [
        url === null || !reported.has(normalized(url))
          ? route
          : withNetwork(route, tailscaleOrigins.has(normalized(url))),
      ];
    }
    if (url === null || !reported.has(normalized(url)) || known.has(normalized(url))) return [];
    known.add(normalized(url));
    return [withNetwork(route, tailscaleOrigins.has(normalized(url)))];
  });
  let next: ReadonlyArray<ConnectionRoute> = kept;
  for (const url of reported.values()) {
    if (known.has(url.origin)) continue;
    const httpBaseUrl = `${url.origin}/`;
    const connectionId = learnedConnectionId(
      entry.target.environmentId,
      url.origin,
      sharedCredential,
    );
    next = insertRoute(next, {
      target: new BearerConnectionTarget({
        environmentId: entry.target.environmentId,
        label: entry.target.label,
        connectionId,
      }),
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId,
          environmentId: entry.target.environmentId,
          label: entry.target.label,
          httpBaseUrl,
          wsBaseUrl: `wss://${url.host}/`,
          learned: true,
          ...(authorization === undefined ? {} : { authorization }),
          ...(tailscaleOrigins.has(url.origin) ? { network: "tailscale" as const } : {}),
        }),
      ),
    });
  }
  const signature = (routes: ReadonlyArray<ConnectionRoute>) =>
    routes
      .map(
        (route) =>
          `${connectionRouteId(route.target)} ${routeHttpBaseUrl(route) ?? ""} ${connectionRouteKind(route)}`,
      )
      .join("\n");
  return signature(saved) === signature(next) ? null : next;
}

/** Routes a connect may use: loopback or HTTPS, never a plain-http remote address. */
export function usableRoutes(entry: ConnectionCatalogEntry): ReadonlyArray<ConnectionRoute> {
  return connectionRoutes(entry).filter(isSupportedRoute);
}

export function isSupportedRoute(route: ConnectionRoute): boolean {
  const url = routeHttpBaseUrl(route);
  return url === null || isSupportedAddress(url);
}

export interface ReportedEndpoint {
  readonly httpBaseUrl: string;
  readonly kind?: string;
}

function withNetwork(route: ConnectionRoute, tailscale: boolean): ConnectionRoute {
  const profile = Option.getOrNull(route.profile);
  if (profile?._tag !== "BearerConnectionProfile") return route;
  if ((profile.network === "tailscale") === tailscale) return route;
  return {
    target: route.target,
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: profile.connectionId,
        environmentId: profile.environmentId,
        label: profile.label,
        httpBaseUrl: profile.httpBaseUrl,
        wsBaseUrl: profile.wsBaseUrl,
        ...(profile.learned === undefined ? {} : { learned: profile.learned }),
        ...(profile.authorization === undefined ? {} : { authorization: profile.authorization }),
        ...(tailscale ? { network: "tailscale" as const } : {}),
        ...(profile.pairedOver === undefined ? {} : { pairedOver: profile.pairedOver }),
      }),
    ),
  };
}

function learnedConnectionId(
  environmentId: string,
  origin: string,
  sharedCredential: string | undefined,
): string {
  return sharedCredential === undefined
    ? `learned:${environmentId}:${origin}`
    : `learned:${environmentId}:${origin}@${sharedCredential}`;
}

export function credentialConnectionId(connectionId: string): string {
  const at = connectionId.indexOf("@");
  return connectionId.startsWith("learned:") && at !== -1
    ? connectionId.slice(at + 1)
    : connectionId;
}

export function isLearned(route: ConnectionRoute): boolean {
  const profile = Option.getOrNull(route.profile);
  return profile?._tag === "BearerConnectionProfile" && profile.learned === true;
}

/**
 * The route whose address the user typed, and can change. One found through another route borrows
 * that route's sign-in, and T3 Connect keeps its own routes current.
 */
export const typedAddressRoute = (entry: ConnectionCatalogEntry): ConnectionRoute | undefined =>
  connectionRoutes(entry).find(
    (route) => route.target._tag === "BearerConnectionTarget" && !isLearned(route),
  );

/** Whether a route's address can be changed here. T3 Connect keeps the ones it knows current. */
export function canEditRouteAddress(entry: ConnectionCatalogEntry, routeId: string): boolean {
  const typed = typedAddressRoute(entry);
  return (
    typed !== undefined && !hasRelayRoute(entry) && connectionRouteId(typed.target) === routeId
  );
}

export function isRelayLearnedRoute(route: ConnectionRoute): boolean {
  const profile = Option.getOrNull(route.profile);
  return (
    profile?._tag === "BearerConnectionProfile" &&
    profile.learned === true &&
    profile.authorization === "t3-connect"
  );
}

/** A route that signs in through T3 Connect, so a code minted over it belongs to that account. */
export function signsInThroughConnect(route: ConnectionRoute | undefined): boolean {
  return (
    route !== undefined &&
    (route.target._tag === "RelayConnectionTarget" || isRelayLearnedRoute(route))
  );
}

export function isPairedOverConnect(route: ConnectionRoute): boolean {
  const profile = Option.getOrNull(route.profile);
  return profile?._tag === "BearerConnectionProfile" && profile.pairedOver === "t3-connect";
}

/**
 * What a T3 Connect sign-out leaves: no Connect route, nothing learned through it, and no
 * address paired with a code minted over it, so the next account inherits none of them.
 */
export function routesAfterSignOut(
  routes: ReadonlyArray<ConnectionRoute>,
): ReadonlyArray<ConnectionRoute> {
  return routes
    .filter((route) => route.target._tag === "RelayConnectionTarget" || isPairedOverConnect(route))
    .reduce(
      (remaining, route) => routesAfterRemoving(remaining, connectionRouteId(route.target)),
      routes,
    );
}

/**
 * A learned route borrows the credential of the route it was learned over, so
 * it cannot outlive that route: removing T3 Connect also removes routes learned
 * through it, and removing a paired address removes routes that borrow its
 * token.
 */
export function routesAfterRemoving(
  routes: ReadonlyArray<ConnectionRoute>,
  removedId: string,
): ReadonlyArray<ConnectionRoute> {
  const removed = routes.find((route) => connectionRouteId(route.target) === removedId);
  if (removed === undefined) return routes;
  return routes.filter((route) => {
    if (route === removed) return false;
    if (!isLearned(route)) return true;
    if (isRelayLearnedRoute(route)) {
      return removed.target._tag !== "RelayConnectionTarget";
    }
    return credentialConnectionId(connectionRouteId(route.target)) !== removedId;
  });
}

/**
 * A route is offered for removal only when removing it leaves a route behind.
 * A learned route would be learned again, and the last route a learned route
 * borrows from would take the whole environment with it.
 */
export function canRemoveRoute(
  routes: ReadonlyArray<ConnectionRoute>,
  route: ConnectionRoute,
): boolean {
  return (
    !isLearned(route) && routesAfterRemoving(routes, connectionRouteId(route.target)).length > 0
  );
}

/**
 * A dragged route order shows until the saved routes catch up with it. It is
 * stale, and returns null, once the saved order matches it or the saved routes
 * are no longer the same set: kept any longer, it would hide a route added
 * later whenever the count happened to match again.
 */
export function pendingRouteOrder(
  pending: ReadonlyArray<string> | null,
  savedIds: ReadonlyArray<string>,
): ReadonlyArray<string> | null {
  if (pending === null || pending.length !== savedIds.length) return null;
  const saved = new Set(savedIds);
  if (!pending.every((id) => saved.has(id))) return null;
  return pending.some((id, index) => id !== savedIds[index]) ? pending : null;
}

/** Whether a T3 Connect sign-out removes the whole environment. */
export function removedWithRelay(entry: ConnectionCatalogEntry): boolean {
  return routesAfterSignOut(connectionRoutes(entry)).length === 0;
}
