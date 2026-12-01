import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { unresponsiveMachinesKey } from "./unresponsiveMachines";

type Shell = Pick<EnvironmentThreadShell, "environmentId" | "connectionPhase" | "runtime">;

const shell = (
  environmentId: string,
  connectionPhase: Shell["connectionPhase"],
  status: "running" | "idle" | null,
): Shell =>
  ({
    environmentId: EnvironmentId.make(environmentId),
    connectionPhase,
    runtime: status === null ? null : { status, activeRunId: null },
  }) as Shell;

describe("unresponsiveMachinesKey", () => {
  it("names unreachable machines whose threads were working", () => {
    expect(
      unresponsiveMachinesKey([
        shell("mini", "reconnecting", "running"),
        shell("nas", "error", "running"),
        shell("mini", "reconnecting", "running"),
      ]),
    ).toBe("mini nas");
  });

  it("stays quiet for idle threads, healthy machines, and this device being offline", () => {
    expect(
      unresponsiveMachinesKey([
        shell("mini", "reconnecting", "idle"),
        shell("box", "reconnecting", null),
        shell("nas", "connected", "running"),
        shell("laptop", "offline", "running"),
      ]),
    ).toBe("");
  });
});
