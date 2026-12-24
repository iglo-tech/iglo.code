import { EnvironmentId, NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";

const environmentId = EnvironmentId.make("local");
const botId = ThreadId.make("bot");
const home = ProjectId.make("home");
const other = ProjectId.make("other");
const shell = (id: string, extra: Partial<EnvironmentThreadShell> = {}) => ({
  ...makeThreadFixture({ environmentId, id: ThreadId.make(id), projectId: home, title: id }),
  ...extra,
});
const fixture = vi.hoisted(() => ({
  bot: null as EnvironmentThreadShell | null,
  shells: [] as EnvironmentThreadShell[],
  subagents: [] as OrchestrationV2Subagent[],
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: () => fixture.bot,
  useQuietThreadShells: () => fixture.shells,
  useQuietThreadProjection: (() => ({ projection: { subagents: fixture.subagents } })) as never,
  useProjects: () =>
    [
      { id: home, environmentId, title: "Home project" },
      { id: other, environmentId, title: "Other project" },
    ] as never,
}));

import { BotThreadsPanel } from "./BotThreadsPanel";

const at = (second: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 4, 0, 0, second));
const delegated: OrchestrationV2Subagent = {
  id: NodeId.make("node-delegated"),
  threadId: botId,
  runId: RunId.make("run"),
  parentNodeId: NodeId.make("node-parent"),
  origin: "app_owned",
  createdBy: "agent",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerThreadId: null,
  childThreadId: ThreadId.make("delegated-child"),
  nativeTaskRef: null,
  prompt: "Check the build",
  title: "Check the build",
  model: null,
  status: "completed",
  result: null,
  startedAt: at(1),
  completedAt: at(2),
  updatedAt: at(2),
};

it("lists the threads a bot launched or delegated to as links with project and status", async () => {
  fixture.bot = shell("bot", { isBot: true });
  fixture.shells = [
    fixture.bot,
    shell("Launched in other", {
      projectId: other,
      launchedByThreadId: botId,
      createdAt: "2026-12-04T00:00:05.000Z",
      latestRun: { runId: RunId.make("launched-run"), status: "running" } as never,
    }),
    shell("Unrelated"),
    shell("Launched by someone else", { launchedByThreadId: ThreadId.make("not-the-bot") }),
  ];
  fixture.subagents = [delegated];
  await using screen = await render(
    <BotThreadsPanel environmentId={environmentId} threadId={botId} />,
    { router: `/${environmentId}/${botId}` },
  );

  const rows = screen.container.querySelectorAll("[data-bot-thread-row]");
  expect([...rows].map((row) => row.textContent)).toEqual([
    "Launched in otherOther project· Running",
    "Check the buildHome project· Done",
  ]);
  await screen.getByRole("button", { name: /Launched in other/ }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(`/${environmentId}/Launched in other`),
  );
});

it("shows nothing for a thread that is not a bot", async () => {
  fixture.bot = shell("bot");
  fixture.shells = [shell("Launched", { launchedByThreadId: botId })];
  fixture.subagents = [delegated];
  await using screen = await render(
    <BotThreadsPanel environmentId={environmentId} threadId={botId} />,
    { router: `/${environmentId}/${botId}` },
  );
  expect(screen.container.querySelector("[data-bot-threads-panel]")).toBeNull();
});
