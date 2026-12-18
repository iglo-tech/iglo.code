import { EnvironmentId, type PeerLinkSummary } from "@t3tools/contracts";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import * as DateTime from "effect/DateTime";
import { Option } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { FleetDetails } from "./EnvironmentsMapDetails";
import {
  buildFleetGraph,
  type FleetEnvironmentInput,
  fleetEnvironmentNodeId,
  fleetStacks,
} from "@t3tools/client-runtime/environments-map";

vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));
// One linked machine on the map, so a search can reach a node that is not this browser.
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments: [
      {
        environmentId: EnvironmentId.make("desk"),
        label: "Desk",
        displayUrl: "http://localhost:12345",
        relayManaged: false,
        pinned: false,
        entry: {
          target: new PrimaryConnectionTarget({
            environmentId: EnvironmentId.make("desk"),
            label: "Desk",
            httpBaseUrl: "http://localhost:12345",
            wsBaseUrl: "ws://localhost:12345/ws",
          }),
          profile: Option.none(),
          enabled: true,
        },
        connection: { phase: "connected", error: null, traceId: null },
        refusedRouteIds: [],
        serverConfig: null,
      },
    ],
    presentationById: new Map(),
  }),
}));

// What "Check now" asked for; the check itself is the server's.
const checks = vi.hoisted(() => [] as Array<unknown>);
vi.mock(import("~/state/peerLinks"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const EffectModule = await import("effect/Effect");
  const granted = Atom.make(true);
  return {
    ...actual,
    peerLinkEnvironment: {
      ...actual.peerLinkEnvironment,
      check: {
        ...actual.peerLinkEnvironment.check,
        permissionAtom: () => granted,
        run: (_registry: unknown, input: unknown) =>
          EffectModule.sync(() => {
            checks.push(input);
          }),
      } as never,
    },
  };
});

const linkedAt = DateTime.makeUnsafe("2026-11-19T12:00:00.000Z");
const hubLinks: ReadonlyArray<PeerLinkSummary> = Array.from({ length: 10 }, (_, index) => ({
  environmentId: EnvironmentId.make(`vm-${index + 1}`),
  label: `vm-${index + 1}`,
  urls: [],
  access: "approval-required",
  linkedAt,
  expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
}));
const hub: FleetEnvironmentInput = {
  environmentId: EnvironmentId.make("hub"),
  label: "hub",
  machine: "server",
  phase: "connected",
  enabled: true,
  routes: [],
  activeRouteId: null,
  refusedRouteIds: [],
  offersLinks: true,
  canWriteAccess: true,
  hasLinkAddress: true,
  outgoing: { state: "loaded", links: hubLinks },
};

describe("EnvironmentsMap", () => {
  it("adds a machine known only through a link as that machine, at its address", async () => {
    const vm = EnvironmentId.make("vm-1");
    const graph = buildFleetGraph({
      clientLabel: "This browser",
      environments: [
        {
          ...hub,
          outgoing: {
            state: "loaded",
            links: [{ ...hubLinks[0]!, urls: ["https://vm.example.ts.net"] }],
          },
        },
      ],
      connectMachines: [],
      now: linkedAt,
    });
    const onAddEnvironment = vi.fn();
    await using _screen = await render(
      <FleetDetails
        graph={graph}
        stacks={fleetStacks(graph, new Set())}
        environments={[]}
        connectProblem={null}
        selection={{ kind: "node", id: fleetEnvironmentNodeId(vm) }}
        found={null}
        onSelect={() => {}}
        onLinkFrom={() => {}}
        onLinkBack={() => {}}
        onToggleStack={() => {}}
        renderSavedEnvironment={() => null}
        renderConnectMachine={() => null}
        onAddEnvironment={onAddEnvironment}
      />,
    );

    await page.getByRole("button", { name: "Add environment" }).click();

    // The pairing code goes only to an address that still answers as this machine.
    expect(onAddEnvironment).toHaveBeenCalledWith({
      environmentId: vm,
      label: "vm-1",
      host: "https://vm.example.ts.net",
    });
  });

  it("checks a failing link now from its details", async () => {
    const failing: FleetEnvironmentInput = {
      ...hub,
      outgoing: {
        state: "loaded",
        links: [{ ...hubLinks[0]!, lastError: "The linked environment stopped answering." }],
      },
    };
    const graph = buildFleetGraph({
      clientLabel: "This browser",
      environments: [failing],
      connectMachines: [],
      now: linkedAt,
    });
    const edge = graph.edges.find((entry) => entry.kind === "link")!;
    checks.length = 0;
    await using screen = await render(
      <FleetDetails
        graph={graph}
        stacks={[]}
        environments={[]}
        connectProblem={null}
        selection={{ kind: "edge", id: edge.id }}
        found={null}
        onSelect={() => {}}
        onLinkFrom={() => {}}
        onLinkBack={() => {}}
        onToggleStack={() => {}}
        renderSavedEnvironment={() => null}
        renderConnectMachine={() => null}
        onAddEnvironment={() => {}}
      />,
    );
    await expect
      .element(screen.getByText("The linked environment stopped answering."))
      .toBeVisible();
    await screen.getByRole("button", { name: "Check now" }).click();
    await vi.waitFor(() =>
      expect(checks).toEqual([{ environmentId: "hub", input: { environmentId: "vm-1" } }]),
    );
  });
});
