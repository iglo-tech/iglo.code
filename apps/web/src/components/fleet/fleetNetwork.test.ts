import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { FleetHost } from "./fleetHosts";
import {
  fleetHostNetwork,
  fleetMapColumns,
  fleetMapRows,
  fleetNetwork,
  type FleetLinkList,
} from "./fleetNetwork";

const id = (value: string) => EnvironmentId.make(value);
const now = DateTime.makeUnsafe("2026-11-28T00:00:00.000Z");
const host = (name: string): FleetHost => ({
  environmentId: id(name),
  label: name,
  viaEnvironmentId: null,
  viaLabel: null,
  availability: "live",
});
const link = (target: string, overrides: Partial<PeerLinkSummary> = {}): PeerLinkSummary => ({
  environmentId: id(target),
  label: target,
  urls: [`https://${target}.example.ts.net`],
  access: "full-access",
  linkedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
  expiresAt: DateTime.makeUnsafe("2027-06-01T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
  ...overrides,
});
const loaded = (...links: PeerLinkSummary[]): FleetLinkList => ({ state: "loaded", links });
const mesh = (names: ReadonlyArray<string>) =>
  new Map(
    names.map((name) => [
      id(name),
      loaded(...names.filter((other) => other !== name).map((other) => link(other))),
    ]),
  );

describe("fleetNetwork", () => {
  it("calls a mesh where everyone links everyone fully linked, with nothing to report", () => {
    const names = ["a", "b", "c", "d"];
    const network = fleetNetwork({ hosts: names.map(host), lists: mesh(names), now });
    expect(network.links).toBe(12);
    expect(network.fullyLinked).toBe(true);
    expect(network.problems).toEqual([]);
    expect(fleetHostNetwork(network, id("a"))).toEqual({
      peers: 3,
      known: true,
      problems: [],
      tone: "ok",
    });
  });

  it("does not claim a full mesh while one machine's links are unread", () => {
    const lists = mesh(["a", "b", "c"]);
    lists.set(id("c"), { state: "error" });
    const network = fleetNetwork({ hosts: ["a", "b", "c"].map(host), lists, now });
    expect(network.fullyLinked).toBe(false);
    expect(network.unreadable).toEqual([{ environmentId: id("c"), label: "c" }]);
    // Others' links still say who c is linked with.
    expect(fleetHostNetwork(network, id("c")).peers).toBe(2);
  });

  it("puts broken links first and marks both ends", () => {
    const lists = new Map([
      [
        id("a"),
        loaded(
          link("b", { lastError: "token revoked" }),
          link("c", { expiresAt: DateTime.makeUnsafe("2026-11-30T00:00:00.000Z") }),
        ),
      ],
      [id("b"), loaded(link("a"))],
      [id("c"), { state: "loading" } as const],
    ]);
    const network = fleetNetwork({ hosts: ["a", "b", "c"].map(host), lists, now });
    expect(network.checking).toBe(true);
    expect(
      network.problems.map((problem) => [problem.fromLabel, problem.toLabel, problem.tone]),
    ).toEqual([
      ["a", "b", "critical"],
      ["a", "c", "warning"],
    ]);
    expect(fleetHostNetwork(network, id("b")).tone).toBe("critical");
    expect(fleetHostNetwork(network, id("c")).tone).toBe("warning");
    expect(fleetHostNetwork(network, id("a")).problems).toHaveLength(2);
  });

  it("does not call a machine unlinked before any list names it", () => {
    const lists = new Map<EnvironmentId, FleetLinkList>([
      [id("a"), { state: "loading" }],
      [id("b"), { state: "error" }],
    ]);
    const network = fleetNetwork({ hosts: ["a", "b"].map(host), lists, now });
    expect(fleetHostNetwork(network, id("a")).known).toBe(false);
    expect(fleetHostNetwork(network, id("b")).known).toBe(false);
    const read = fleetNetwork({
      hosts: ["a", "b"].map(host),
      lists: new Map([[id("a"), loaded()]]),
      now,
    });
    expect(fleetHostNetwork(read, id("a"))).toMatchObject({ known: true, peers: 0 });
  });

  it("counts a repeated link and ignores one to itself", () => {
    const lists = new Map([[id("a"), loaded(link("b"), link("b"), link("a"))]]);
    const network = fleetNetwork({ hosts: ["a", "b"].map(host), lists, now });
    expect(network.links).toBe(1);
    expect(fleetHostNetwork(network, id("b")).peers).toBe(1);
  });

  it("names a link target outside the fleet by the link's own label", () => {
    const lists = new Map([[id("a"), loaded(link("ghost", { status: "unreachable" }))]]);
    const network = fleetNetwork({ hosts: [host("a")], lists, now });
    expect(network.problems[0]?.toLabel).toBe("ghost");
    expect(network.problems[0]?.tone).toBe("warning");
  });
});

describe("fleet map rows", () => {
  it("fits columns to the width, between one and four", () => {
    expect(fleetMapColumns(200, 300, 16)).toBe(1);
    expect(fleetMapColumns(616, 300, 16)).toBe(2);
    expect(fleetMapColumns(5000, 300, 16)).toBe(4);
  });

  it("wraps any count into rows", () => {
    expect(fleetMapRows([1, 2, 3, 4, 5, 6, 7], 3)).toEqual([[1, 2, 3], [4, 5, 6], [7]]);
    expect(fleetMapRows([], 3)).toEqual([]);
  });
});
