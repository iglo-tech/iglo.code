import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, it, describe } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  deriveProviderInstanceEntries,
  resolveProviderInstanceInitials,
} from "~/providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";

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
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
}

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return limitsProvider(instanceId, {
        checkedAt,
        windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
      });
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("↻ +30%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ +30% in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});

describe("UsageLimitsPooled stale readings and elapsed resets", () => {
  it("dims a card whose checks failed, says when it was last checked, and shows an elapsed reset as refilled", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              limitsProvider("antigravity", {
                checkedAt: "2026-10-25T16:00:00.000Z",
                stale: { since: "2026-10-25T18:30:00.000Z" },
                windows: [
                  {
                    id: "gemini-5h",
                    kind: "session",
                    label: "Gemini · 5-hour",
                    usedPercent: 100,
                    windowDurationMins: 300,
                    resetsAt: "2026-10-25T21:10:00.000Z",
                  },
                ],
              }),
            ],
          },
        },
      ],
    ]);
    // Both the failed check and the window reset are in the past at this point.
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T22:00:00Z")} />,
    );

    const staleLine = screen.getByText(/Stale since /);
    await expect.element(staleLine).toBeVisible();
    expect(staleLine.element().closest(".rounded-lg")).toHaveClass(/opacity-60/);
    // The exhausted-looking window reset at 21:10, so it reads as fully available again.
    await expect.element(screen.getByRole("button", { name: /100% left, reset/ })).toBeVisible();
    await expect.element(screen.getByText("100%").first()).toBeVisible();
  });

  it("dims a pooled card when only one of its two accounts is stale", async () => {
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
                windows: [
                  {
                    id: "five_hour",
                    kind: "session",
                    label: "5-hour",
                    usedPercent: 80,
                    windowDurationMins: 300,
                    resetsAt: "2026-10-25T23:00:00.000Z",
                  },
                ],
              }),
              limitsProvider("fresh-account", {
                checkedAt: "2026-10-25T21:50:00.000Z",
                windows: [
                  {
                    id: "five_hour",
                    kind: "session",
                    label: "5-hour",
                    usedPercent: 20,
                    windowDurationMins: 300,
                    resetsAt: "2026-10-25T23:30:00.000Z",
                  },
                ],
              }),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T22:00:00Z")} />,
    );

    // ANY stale member dims the card, not only when every member is stale.
    const staleLine = screen.getByText(/Stale since /);
    await expect.element(staleLine).toBeVisible();
    expect(staleLine.element().closest(".rounded-lg")).toHaveClass(/opacity-60/);
    // Both members still render their segments.
    await expect.element(screen.getByText("5-hour").first()).toBeVisible();
  });

  it("shows a fresh card with its last-checked time and no dimming", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              limitsProvider("codex", {
                checkedAt: "2026-10-25T16:00:00.000Z",
                windows: [
                  {
                    id: "five_hour",
                    kind: "session",
                    label: "5-hour",
                    usedPercent: 40,
                    windowDurationMins: 300,
                    resetsAt: "2026-10-25T23:00:00.000Z",
                  },
                ],
              }),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T22:00:00Z")} />,
    );

    const checkedLine = screen.getByText(/Last checked (?!.*stale)/);
    await expect.element(checkedLine).toBeVisible();
    expect(checkedLine.element().closest(".rounded-lg")).not.toHaveClass(/opacity-60/);
    await expect.element(screen.getByText("60%").first()).toBeVisible();
  });
});

const badgeNow = Date.parse("2026-01-01T00:00:00.000Z");

function claude(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: `${instanceId}@example.com` },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-01-01T00:00:00.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt,
          windowDurationMins: 7 * 24 * 60,
        },
      ],
    },
  };
}

it.each([
  ["default account resets first", "2026-01-03T00:00:00.000Z", "2026-01-07T00:00:00.000Z"],
  ["second account resets first", "2026-01-07T00:00:00.000Z", "2026-01-03T00:00:00.000Z"],
])("popover badges match the model picker when the %s", async (_, defaultReset, secondReset) => {
  const providers = [
    claude("claudeAgent", 88, defaultReset),
    claude("claudeAgent_2", 0, secondReset),
  ];
  const entries = deriveProviderInstanceEntries(providers);
  const [defaultBadge, secondBadge] = entries.map((entry) =>
    resolveProviderInstanceInitials(entry, entries),
  );
  expect(defaultBadge).not.toBe(secondBadge);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        now={badgeNow}
        presentations={
          new Map([
            [
              EnvironmentId.make("primary"),
              { entry: { target: { label: "Local" } }, serverConfig: { providers } },
            ],
          ])
        }
      />
    </RegistryContext.Provider>,
  );

  const popoverBadge = async (segment: RegExp, left: string) => {
    await screen.getByRole("button", { name: segment }).first().hover();
    // The outgoing segment's panel stays mounted while the shared popover moves.
    const panel = () => page.getByRole("dialog").query()?.querySelector("[data-current]");
    await expect.poll(() => panel()?.textContent).toContain(left);
    return panel()?.querySelector("[aria-hidden]:not(svg)")?.textContent;
  };
  expect({
    default: await popoverBadge(/12% left/, "12%"),
    second: await popoverBadge(/100% left/, "100%"),
  }).toEqual({ default: defaultBadge, second: secondBadge });
});
