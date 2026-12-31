import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import { mSource } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import { pullRequestRoutingConnectionKey } from "./pullRequestRoutingPermissions.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "./model.ts";
import {
  canEditRouteAddress,
  connectionRouteId,
  connectionRouteKind,
  connectionRouteLabelText,
  credentialConnectionId,
  insertRoute,
  entryWithRoutes,
  mergeLearnedRoutes,
  isDirectUploadConnection,
  routeKeepsItsHost,
  routesAfterRemoving,
  upsertRoute,
  usableRoutes,
} from "./routes.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");

function direct(id: string, httpBaseUrl: string): ConnectionRoute {
  return {
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Desk",
      connectionId: id,
    }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: id,
        environmentId: ENVIRONMENT_ID,
        label: "Desk",
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      }),
    ),
  };
}

function learned(id: string, httpBaseUrl: string): ConnectionRoute {
  const route = direct(id, httpBaseUrl);
  const profile = Option.getOrThrow(route.profile) as BearerConnectionProfile;
  return {
    target: route.target,
    profile: Option.some(new BearerConnectionProfile({ ...profile, learned: true })),
  };
}

const RELAY: ConnectionRoute = {
  target: new RelayConnectionTarget({ environmentId: ENVIRONMENT_ID, label: "Desk" }),
  profile: Option.none(),
};
const LOOPBACK = direct("loopback", "http://127.0.0.1:3773/");
const TAILNET = direct("tailnet", "https://desk.tail1234.ts.net/");
const PUBLIC = direct("public", "https://desk.example.com/");

describe("connection routes", () => {
  it("knows which addresses reach the same machine on every network", () => {
    expect(routeKeepsItsHost(PUBLIC)).toBe(true);
    expect(routeKeepsItsHost(TAILNET)).toBe(true);
    expect(routeKeepsItsHost(LOOPBACK)).toBe(true);
    expect(routeKeepsItsHost(direct("http", "http://desk.example.com/"))).toBe(false);
    expect(routeKeepsItsHost(RELAY)).toBe(false);
  });

  it("uses only loopback and HTTPS routes, dropping saved LAN and plain tailnet addresses", () => {
    const entry = entryWithRoutes({ target: RELAY.target, profile: RELAY.profile, enabled: true }, [
      LOOPBACK,
      direct("lan", "http://192.168.1.10:3773/"),
      direct("ts-ip", "http://100.101.102.103:3773/"),
      TAILNET,
      RELAY,
    ]);
    expect(usableRoutes(entry)).toEqual([LOOPBACK, TAILNET, RELAY]);
  });

  it("takes large uploads only on loopback and Tailscale routes it reaches itself", () => {
    const connection = (route: ConnectionRoute, httpBaseUrl: string) => ({
      target: route.target,
      httpBaseUrl,
    });
    const direct = (httpBaseUrl: string) =>
      isDirectUploadConnection(connection(LOOPBACK, httpBaseUrl));
    expect(direct("http://127.0.0.1:3773/")).toBe(true);
    expect(direct("https://desk.tail1234.ts.net/")).toBe(true);
    expect(direct("https://desk.example.com/")).toBe(false);
    // A short MagicDNS name also resolves on a LAN, so only the server's view of the peer counts.
    expect(direct("https://desk/")).toBe(false);
    expect(isDirectUploadConnection(connection(TAILNET, "https://desk/"), true)).toBe(true);
    // A relay's address says nothing about the path the bytes take.
    expect(isDirectUploadConnection(connection(RELAY, "http://127.0.0.1:3773/"), true)).toBe(false);
    expect(isDirectUploadConnection(null)).toBe(false);
  });

  it("translates the Tailscale HTTPS label", () => {
    const resolve: M = (encodedMsg, options) => {
      const english = mSource(encodedMsg, options);
      return `[${english}]` as typeof english;
    };
    expect(connectionRouteLabelText(TAILNET, resolve)).toBe("[Tailscale HTTPS]");
  });

  it("lets only the typed address be edited, also when it is the first route", () => {
    const entry = entryWithRoutes({ ...PUBLIC, enabled: true } as ConnectionCatalogEntry, [
      PUBLIC,
      learned("tailnet", "https://desk.tail1234.ts.net/"),
    ]);
    expect(canEditRouteAddress(entry, "public")).toBe(true);
    expect(canEditRouteAddress(entry, "tailnet")).toBe(false);
    expect(canEditRouteAddress(entryWithRoutes(entry, [PUBLIC, RELAY]), "public")).toBe(false);
  });

  it("places a new route after faster kinds and ahead of T3 Connect", () => {
    expect(insertRoute([RELAY], LOOPBACK)).toEqual([LOOPBACK, RELAY]);
    expect(insertRoute([LOOPBACK, RELAY], TAILNET)).toEqual([LOOPBACK, TAILNET, RELAY]);
    expect(insertRoute([TAILNET], LOOPBACK)).toEqual([LOOPBACK, TAILNET]);
    expect(insertRoute([LOOPBACK, TAILNET], RELAY)).toEqual([LOOPBACK, TAILNET, RELAY]);
    expect(insertRoute([PUBLIC], TAILNET)).toEqual([TAILNET, PUBLIC]);
  });

  it("puts a newly paired route ahead of saved routes of the same kind", () => {
    const pasted = direct("localhost", "http://localhost:3773/");
    expect(upsertRoute([LOOPBACK, TAILNET], pasted)).toEqual([pasted, LOOPBACK, TAILNET]);
  });
});

describe("learned routes", () => {
  const relayOnly: ConnectionCatalogEntry = {
    target: RELAY.target,
    profile: RELAY.profile,
    enabled: true,
  };
  const ids = (routes: ReadonlyArray<ConnectionRoute> | null) =>
    routes?.map((route) => connectionRouteId(route.target)) ?? null;
  const profileOf = (route: ConnectionRoute) => Option.getOrThrow(route.profile);
  const TS_URL = "https://desk.tail1234.ts.net/";
  const TS_ORIGIN = "https://desk.tail1234.ts.net";

  it("learns a Tailscale address over T3 Connect, ahead of it, using the T3 Connect credential", () => {
    const routes = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ kind: "tailnet", httpBaseUrl: TS_URL }],
    });
    expect(ids(routes)).toEqual([`learned:${ENVIRONMENT_ID}:${TS_ORIGIN}`, "relay"]);
    expect(profileOf(routes![0]!)).toMatchObject({
      learned: true,
      authorization: "t3-connect",
      network: "tailscale",
      wsBaseUrl: "wss://desk.tail1234.ts.net/",
    });
  });

  it("replaces a learned address when the server reports a new one", () => {
    const first = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: TS_URL }],
    })!;
    const moved = mergeLearnedRoutes({
      entry: entryWithRoutes(relayOnly, first),
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "https://nas.tail1234.ts.net/" }],
    });
    expect(ids(moved)).toEqual([`learned:${ENVIRONMENT_ID}:https://nas.tail1234.ts.net`, "relay"]);
  });

  it("never learns plain HTTP addresses an older server still reports", () => {
    expect(
      mergeLearnedRoutes({
        entry: relayOnly,
        activeRoute: RELAY,
        reported: [
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
          { httpBaseUrl: "http://127.0.0.1:3773/" },
        ],
      }),
    ).toBeNull();
  });

  it("leaves user routes alone and does not learn an address already saved", () => {
    const entry = entryWithRoutes(relayOnly, [TAILNET, RELAY]);
    expect(
      mergeLearnedRoutes({ entry, activeRoute: RELAY, reported: [{ httpBaseUrl: TS_ORIGIN }] }),
    ).toBeNull();
    expect(mergeLearnedRoutes({ entry, activeRoute: RELAY, reported: [] })).toBeNull();
  });

  it("borrows the paired token when learned over a bearer route", () => {
    const routes = mergeLearnedRoutes({
      entry: entryWithRoutes(relayOnly, [LOOPBACK]),
      activeRoute: LOOPBACK,
      reported: [{ httpBaseUrl: TS_URL }],
    })!;
    const learned = routes.find((route) => connectionRouteKind(route) === "tailnet")!;
    expect(profileOf(learned)).not.toHaveProperty("authorization");
    expect(credentialConnectionId(connectionRouteId(learned.target))).toBe("loopback");
  });

  it("removes learned routes along with the route whose credential they borrow", () => {
    const overRelay = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: TS_URL }],
    })!;
    expect(routesAfterRemoving(overRelay, "relay")).toEqual([]);

    const overLoopback = mergeLearnedRoutes({
      entry: entryWithRoutes(relayOnly, [LOOPBACK, RELAY]),
      activeRoute: LOOPBACK,
      reported: [{ httpBaseUrl: TS_URL }],
    })!;
    expect(ids(routesAfterRemoving(overLoopback, "loopback"))).toEqual(["relay"]);
    expect(ids(routesAfterRemoving(overLoopback, "relay"))).toHaveLength(2);
  });

  it("keeps pull request routing trust when a route is learned", () => {
    const learned = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: TS_URL }],
    })!;
    expect(pullRequestRoutingConnectionKey(entryWithRoutes(relayOnly, learned))).toBe(
      pullRequestRoutingConnectionKey(relayOnly),
    );
  });

  it("keeps the T3 Connect credential when learning over a learned T3 Connect route", () => {
    const first = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: TS_URL }],
    })!;
    const next = mergeLearnedRoutes({
      entry: entryWithRoutes(relayOnly, first),
      activeRoute: first[0]!,
      reported: [{ httpBaseUrl: TS_URL }, { httpBaseUrl: "https://desk.example.com/" }],
    })!;
    for (const route of next.filter((candidate) => connectionRouteKind(candidate) !== "relay")) {
      expect(profileOf(route)).toMatchObject({ authorization: "t3-connect" });
      expect(connectionRouteId(route.target)).not.toContain("@");
    }
  });
});
