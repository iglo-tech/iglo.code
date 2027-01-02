import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostHealthSnapshot } from "@t3tools/contracts/hostHealth";
import {
  type LocalJob,
  LocalJobId,
  type LocalJobQueueSnapshot,
} from "@t3tools/contracts/localJobs";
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

/** "wh-02" is an older server, which sends no agent count. */
const workingAgents: Record<string, number> = { "wh-01": 3, macbook: 0, "mac-mini": 1 };
const job = (index: number, status: LocalJob["status"]): LocalJob => ({
  id: LocalJobId.make(`job-${index}`),
  command: "vp test",
  label: null,
  cwd: "/",
  priority: "interactive",
  profile: "medium",
  status,
  endReason: null,
  threadId: null,
  projectId: null,
  queuePosition: null,
  promoted: false,
  memoryLimitBytes: 4_000_000_000,
  cpuLimitPercent: 200,
  timeoutMinutes: 60,
  exitCode: null,
  signal: null,
  logBytes: 0,
  createdAt: "2026-11-28T00:00:00.000Z",
  startedAt: null,
  endedAt: null,
});
const jobs = (running: number, queued: number): LocalJobQueueSnapshot => ({
  enforcement: "count",
  paused: false,
  maxConcurrentJobs: 12,
  memoryBudgetBytes: 24_000_000_000,
  memoryReservedBytes: running * 4_000_000_000,
  cpuBudgetPercent: 800,
  cpuReservedPercent: running * 200,
  memoryGuard: { limitPercent: 90, usedPercent: 40, tripped: false },
  running: Array.from({ length: running }, (_, index) => job(index, "running")),
  queued: Array.from({ length: queued }, (_, index) => job(running + index, "queued")),
  recent: [],
});

vi.mock(import("./useHostHealth"), async (original) => ({
  ...(await original()),
  useLocalJobs: (host: FleetHost | null) => ({
    data: host?.label === "wh-01" ? jobs(2, 345) : host?.label === "macbook" ? jobs(0, 0) : null,
    dataUpdatedAt: 0,
    error: null,
    failure: null,
    isSchemaError: false,
    isPending: false,
    isSuccess: true,
    refresh: () => {},
  }),
  useFleetNetwork: () => network,
  useHostHealthSnapshot: (host: FleetHost | null) => ({
    stale: false,
    problem: null,
    data:
      host?.availability === "live"
        ? {
            ...snapshot,
            ...(workingAgents[host.label] === undefined
              ? {}
              : { workingAgents: workingAgents[host.label] }),
          }
        : null,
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

  it("counts working agents and queue jobs, without limits or a guess for older servers", async () => {
    await using screen = await render(<FleetMap hosts={hosts} onOpen={() => {}} />);
    await expect.element(screen.getByText("3 agents working")).toBeVisible();
    const card = (name: string) =>
      screen.getByRole("button", { name: new RegExp(`^${name}`) }).element().textContent;
    expect(card("wh-01")).toContain("Job queue: 2 working · 345 waiting");
    expect(card("wh-01")).not.toMatch(/GB|\/ ?12/);
    expect(card("macbook")).toContain("0 agents working");
    expect(card("macbook")).toContain("Job queue: empty");
    expect(card("mac-mini")).toContain("1 agent working");
    expect(card("wh-02")).not.toMatch(/agents? working/);
  });
});
