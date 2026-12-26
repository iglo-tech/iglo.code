import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { unresponsiveMachinesKey } from "./unresponsiveMachines";

type Shell = Parameters<typeof unresponsiveMachinesKey>[0][number];

const shell = (
  environmentId: string,
  id: string,
  connectionPhase: EnvironmentThreadShell["connectionPhase"],
  overrides: {
    readonly status?: "running" | "idle";
    readonly delegatedFrom?: readonly [string, string];
    readonly handoffTo?: string;
    readonly archived?: boolean;
  } = {},
): Shell =>
  ({
    environmentId: EnvironmentId.make(environmentId),
    id: ThreadId.make(id),
    connectionPhase,
    runtime: overrides.status === undefined ? null : { status: overrides.status },
    archivedAt: overrides.archived ? "2026-12-01T00:00:00.000Z" : null,
    delegatedFrom:
      overrides.delegatedFrom === undefined
        ? null
        : {
            environmentId: EnvironmentId.make(overrides.delegatedFrom[0]),
            threadId: ThreadId.make(overrides.delegatedFrom[1]),
            title: "Parent",
          },
    handoff:
      overrides.handoffTo === undefined
        ? null
        : {
            state: "departing",
            handoffId: "h1",
            environmentId: EnvironmentId.make(overrides.handoffTo),
            label: overrides.handoffTo,
          },
  }) as Shell;

describe("unresponsiveMachinesKey", () => {
  it("stays quiet when a machine is simply off, even mid-run", () => {
    expect(
      unresponsiveMachinesKey([
        shell("macbook", "t1", "reconnecting", { status: "running" }),
        shell("macbook", "t2", "error", { status: "running" }),
        shell("mini", "t3", "connected", { status: "running" }),
      ]),
    ).toBe("");
  });

  it("names a machine holding a delegated task a reachable thread waits on", () => {
    expect(
      unresponsiveMachinesKey([
        shell("mini", "parent", "connected"),
        shell("macbook", "child", "reconnecting", {
          status: "running",
          delegatedFrom: ["mini", "parent"],
        }),
      ]),
    ).toBe("macbook");
  });

  it("ignores delegated tasks that finished, were archived, or whose parent is gone", () => {
    expect(
      unresponsiveMachinesKey([
        shell("mini", "parent", "connected"),
        shell("mini", "archived-parent", "connected", { archived: true }),
        shell("macbook", "done", "reconnecting", {
          status: "idle",
          delegatedFrom: ["mini", "parent"],
        }),
        shell("macbook", "orphan", "reconnecting", {
          status: "running",
          delegatedFrom: ["mini", "missing"],
        }),
        shell("macbook", "stale", "reconnecting", {
          status: "running",
          delegatedFrom: ["mini", "archived-parent"],
        }),
        shell("macbook", "offline-device", "offline", {
          status: "running",
          delegatedFrom: ["mini", "parent"],
        }),
      ]),
    ).toBe("");
  });

  it("names a machine a reachable thread is stuck moving to", () => {
    expect(
      unresponsiveMachinesKey([
        shell("mini", "moving", "connected", { handoffTo: "macbook" }),
        shell("macbook", "other", "reconnecting"),
      ]),
    ).toBe("macbook");
  });
});
