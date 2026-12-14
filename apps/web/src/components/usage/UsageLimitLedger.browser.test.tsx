import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { collectLimitAccounts, collectLimitPools } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { UsageLimitLedger } from "./UsageLimitLedger";

function limitsProvider(
  instanceId: string,
  usageLimits: ServerProvider["usageLimits"],
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName: instanceId,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-25T16:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
}

const fiveHour = (usedPercent: number) => ({
  id: "five_hour",
  kind: "session" as const,
  label: "5-hour",
  usedPercent,
  windowDurationMins: 300,
  resetsAt: "2026-10-25T23:00:00.000Z",
});

describe("UsageLimitLedger stale readings", () => {
  it("dims only the account whose checks failed and says since when", async () => {
    const now = Date.parse("2026-10-25T22:00:00Z");
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              limitsProvider("stale-account", {
                checkedAt: "2026-10-25T16:00:00.000Z",
                stale: { since: "2026-10-25T18:30:00.000Z" },
                windows: [fiveHour(80)],
              }),
              limitsProvider("fresh-account", {
                checkedAt: "2026-10-25T21:50:00.000Z",
                windows: [fiveHour(20)],
              }),
            ],
          },
        },
      ],
    ]);
    const [pool] = collectLimitPools(collectLimitAccounts(presentations), now);
    await using screen = await render(
      <UsageLimitLedger pool={pool!} now={now} showMachine={false} />,
    );

    const staleLine = screen.getByText(/Stale since /);
    await expect.element(staleLine).toBeVisible();
    expect(staleLine.element().closest('[role="row"]')).toHaveClass(/opacity-60/);
    const rows = screen.getByRole("row").elements().slice(1);
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.className.includes("opacity-60"))).toHaveLength(1);
  });
});
