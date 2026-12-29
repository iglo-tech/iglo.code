import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostHealthSnapshot } from "@t3tools/contracts/hostHealth";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import type { FleetHost } from "./fleetHosts";
import { FleetMap } from "./FleetMap";
import { fleetNetwork, type FleetLinkList } from "./fleetNetwork";

const id = (value: string) => EnvironmentId.make(value);
const now = DateTime.makeUnsafe("2026-11-28T00:00:00.000Z");
const NAMES = ["wh-01", "wh-02", "macbook", "mac-mini", "build-box", "gpu-rig", "nas"];
const hosts: FleetHost[] = NAMES.map((name) => ({
  environmentId: id(name),
  label: name,
  viaEnvironmentId: null,
  viaLabel: null,
  availability: name === "nas" ? "offline" : "live",
}));
const link = (target: string, overrides: Partial<PeerLinkSummary> = {}): PeerLinkSummary => ({
  environmentId: id(target),
  label: target,
  urls: [],
  access: "full-access",
  linkedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
  expiresAt: DateTime.makeUnsafe("2027-06-01T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
  ...overrides,
});
const live = NAMES.filter((name) => name !== "nas");
const lists = new Map<EnvironmentId, FleetLinkList>(
  live.map((name) => [
    id(name),
    {
      state: "loaded",
      links: live
        .filter((other) => other !== name)
        .map((other) =>
          name === "mac-mini" && other === "build-box"
            ? link(other, { lastError: "pairing revoked" })
            : link(other),
        ),
    },
  ]),
);
const network = fleetNetwork({ hosts, lists, now });

const snapshot: HostHealthSnapshot = {
  sampledAt: 1,
  metadata: {
    hostname: "host",
    os: "linux",
    osVersion: "Ubuntu 26.04",
    kernel: "7.0",
    arch: "x64",
    cpuModel: "cpu",
    cpuCores: 8,
    uptimeSeconds: 3_600,
  },
  cpu: { utilizationPercent: 12, load1m: 0.4, load5m: 0.3, load15m: 0.2 },
  memory: {
    totalBytes: 16_000_000_000,
    usedBytes: 6_000_000_000,
    availableBytes: 10_000_000_000,
    swapTotalBytes: 0,
    swapUsedBytes: 0,
  },
  disks: [],
  diskIo: { readBytesPerSec: null, writeBytesPerSec: null },
  network: { rxBytesPerSec: 1_000, txBytesPerSec: 1_000 },
  sensors: [],
  alerts: [],
};

vi.mock(import("./useHostHealth"), async (original) => ({
  ...(await original()),
  useFleetNetwork: () => network,
  useHostHealthSnapshot: (host: FleetHost | null) => ({
    stale: false,
    problem: null,
    data: host?.availability === "live" ? snapshot : null,
    dataUpdatedAt: 0,
    error: null,
    failure: null,
    isSchemaError: false,
    isPending: false,
    isSuccess: true,
    refresh: () => {},
  }),
  useHostHealthHistory: () => ({
    data: null,
    dataUpdatedAt: 0,
    error: null,
    failure: null,
    isSchemaError: false,
    isPending: false,
    isSuccess: true,
    refresh: () => {},
  }),
}));

describe("FleetMap", () => {
  it("hangs every machine off the fleet and names only the link in trouble", async () => {
    const container = document.createElement("div");
    container.style.width = "1200px";
    await using screen = await render(<FleetMap hosts={hosts} onOpen={() => {}} />, {
      container,
    });
    await expect.element(screen.getByText("1 broken link")).toBeVisible();
    await expect.element(screen.getByText("mac-mini → build-box")).toBeVisible();
    // Both ends of the broken link say so; the machines it does not touch show their peers.
    await expect.element(screen.getByText("1 link issue").first()).toBeVisible();
    expect(screen.getByText("1 link issue").elements()).toHaveLength(2);
    await expect.element(screen.getByText("Offline", { exact: true })).toBeVisible();
    expect(screen.getByText("5", { exact: true }).elements()).toHaveLength(4);
  });
});
