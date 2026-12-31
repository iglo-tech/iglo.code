import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Cause from "effect/Cause";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  WorkflowRequestError,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowRunsSnapshot,
} from "@t3tools/contracts/workflow";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";

import { render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { WorkflowInbox } from "./WorkflowInbox";
import { Route as WorkflowsRoute } from "../../routes/_chat.workflows";
import { SidebarWorkflowShelf } from "../sidebar/SidebarWorkflowShelf";
import { Sidebar, SidebarProvider } from "../ui/sidebar";
import type { WorkflowServer } from "./workflowInbox.logic";

const environmentId = EnvironmentId.make("laptop");
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString();
const run = (runId: string, title: string): WorkflowRun => ({
  runId,
  workflow: "issue-triage",
  version: 1,
  title,
  status: "waiting",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: at(0),
  updatedAt: at(0),
  endedAt: null,
});
const question = (runId: string, minute: number): WorkflowQuestion => ({
  runId,
  name: "triage",
  request: { title: `${runId}: bug or intended?`, choices: ["Bug", "Intended"] },
  askedAt: at(minute),
  thread: null,
});

const state = vi.hoisted(() => ({
  live: { query: "live" },
  snapshot: { workflows: [], runs: [], questions: [] } as {
    workflows: ReadonlyArray<unknown>;
    runs: ReadonlyArray<unknown>;
    questions: ReadonlyArray<unknown>;
  },
  /** Runs the list leaves out, as the server reads one on its own. */
  unlisted: {} as Record<string, { run: unknown; questions: ReadonlyArray<unknown> }>,
  /** Set when reading a run on its own fails other than with the server's answer. */
  lookupError: null as string | null,
  commands: [] as Array<unknown>,
  fail: null as string | null,
  references: {} as Record<string, ReadonlyArray<unknown>>,
  // What the live subscription says once an answer lands.
  onAnswer: null as (() => void) | null,
  // Holds the answer's reply until it settles, as on a slow connection.
  reply: null as Promise<void> | null,
}));
const canOperate = Atom.make(true);

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom, AsyncResult } = await import("effect/reactivity");
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      workflowsLive: (() => state.live) as never,
      workflowsLiveAcross: ((ids: string) =>
        Atom.make(() =>
          (JSON.parse(ids) as Array<EnvironmentId>).map((id) => ({
            environmentId: id,
            result: AsyncResult.success(state.snapshot),
          })),
        )) as never,
      workflowRun: ((target: { readonly input: { readonly runId: string } }) =>
        target.input) as never,
      answerWorkflowQuestion: {
        ...actual.serverEnvironment.answerWorkflowQuestion,
        permissionAtom: () => canOperate,
      },
    },
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((request: unknown) => {
    const answered = (data: unknown) => ({ data, error: null, isPending: false, refresh: vi.fn() });
    if (request === null) return answered(null);
    if (request === state.live) return answered(state.snapshot);
    const runId = (request as { runId?: string }).runId ?? "";
    const listed = state.snapshot.runs.find((entry) => (entry as WorkflowRun).runId === runId);
    if (listed !== undefined) {
      return answered({ run: listed, steps: [], references: state.references[runId] ?? [] });
    }
    // A run the list leaves out is read on its own; the server has no run a stale link names.
    const unlisted = state.unlisted[runId];
    if (unlisted !== undefined) {
      return answered({ ...unlisted, steps: [], references: state.references[runId] ?? [] });
    }
    const message = `Workflow run ${runId} was not found.`;
    return {
      data: null,
      error: state.lookupError ?? message,
      failure:
        state.lookupError === null ? new WorkflowRequestError({ message }) : new Error("offline"),
      isPending: false,
      refresh: vi.fn(),
    };
  }) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => (value: { readonly input: unknown }) => {
    state.commands.push(value);
    if (state.fail === null) state.onAnswer?.();
    const result =
      state.fail === null
        ? AsyncResult.success(undefined)
        : AsyncResult.failure(Cause.fail({ problem: state.fail }));
    return (state.reply ?? Promise.resolve()).then(() => result);
  }) as never,
}));
// Doubles for the Issues and Pull requests pages' own views: no tracker is read or written.
vi.mock("../issue/IssueDetailPanel", () => ({
  IssueDetailPanel: ({ reference }: { readonly reference: { scope: string; key: string } }) => (
    <div>
      <p>{`Issue view ${reference.scope}#${reference.key}`}</p>
      <button type="button">Close issue</button>
    </div>
  ),
}));
vi.mock("../pullRequest/PullRequestDetailPanel", () => ({
  PullRequestDetailPanel: ({
    reference,
  }: {
    readonly reference: { repository: string; number: number };
  }) => (
    <div>
      <p>{`Pull request view ${reference.repository}#${reference.number}`}</p>
      {/* The real view keeps its composer mounted as a non-modal popup. */}
      <div role="dialog" aria-label="Pull request composer" />
    </div>
  ),
}));
vi.mock("./WorkflowThreadPane", () => ({
  default: () => null,
  WorkflowThreadTabLabel: () => "Agent",
  useOpenThreadPage: () => vi.fn(),
}));
vi.mock(import("../../state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkedEnvironments: (() => new Map()) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentLabel: ((id: EnvironmentId | null) =>
    id === environmentId ? "Laptop" : null) as never,
  useEnvironments: (() => ({ environments: [{ environmentId, label: "Laptop" }] })) as never,
  useConnectedEnvironmentIds: () => [environmentId],
  usePrimaryEnvironmentId: () => environmentId,
}));
vi.mock(import("../../connection/catalog"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      catalogValueAtom: Atom.make({
        isReady: true,
        entries: new Map([
          ["laptop" as EnvironmentId, { enabled: true, target: { _tag: "Remote" } }],
        ]),
      }),
    } as never,
  };
});
vi.mock(import("../../state/presentation"), async (original) => {
  const actual = await original();
  const id = "laptop" as EnvironmentId;
  const serverConfig = { settings: { workflowsEnabled: true } };
  const presentation = Atom.make({ connection: { phase: "connected" }, serverConfig });
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      connectedEnvironmentIdsAtom: Atom.make([id]),
    } as never,
    environmentPresentations: {
      ...actual.environmentPresentations,
      serverConfigsAtom: Atom.make(new Map([[id, serverConfig]])),
      presentationAtom: () => presentation,
    } as never,
  };
});
// The run detail is the Runs view's own; here only where it shows and how it comes back matters.
vi.mock(import("./WorkflowRunFeed"), async (original) => ({
  ...(await original()),
  WorkflowRunFeed: (({
    node,
    context,
    referencesAfter,
  }: {
    readonly node: { readonly run: { readonly title: string } };
    readonly context?: React.ReactNode;
    readonly referencesAfter?: React.ReactNode;
  }) => (
    <div>
      {context}
      <p>{`Run detail ${node.run.title}`}</p>
      {referencesAfter}
    </div>
  )) as never,
}));
vi.mock("../ChatMarkdown", () => ({
  default: ({ text }: { readonly text: string }) => <div>{text}</div>,
}));

async function desktop() {
  const width = window.innerWidth;
  const height = window.innerHeight;
  await browserPage.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => browserPage.viewport(width, height) };
}

const server = (
  id: EnvironmentId,
  label: string,
  snapshot: WorkflowServer["snapshot"],
  status: WorkflowServer["status"] = "ready",
): WorkflowServer => ({ environmentId: id, label, snapshot, status, error: null });
const inbox = (props: Partial<React.ComponentProps<typeof WorkflowInbox>>) => (
  <WorkflowInbox
    servers={[server(environmentId, "Laptop", state.snapshot as WorkflowRunsSnapshot)]}
    scope="needs-you"
    selectedRun={null}
    runOpen={false}
    onOpenRunDetail={vi.fn()}
    onCloseRunDetail={vi.fn()}
    onOpenRun={vi.fn()}
    onLeaveRun={vi.fn()}
    shownTab={null}
    onOpenReference={vi.fn()}
    onCloseLinked={vi.fn()}
    onOpenThread={vi.fn()}
    onOpenDefinitions={vi.fn()}
    onOpenDefinitionsOf={vi.fn()}
    {...props}
  />
);

const selectedRow = () => document.querySelector("[role=option][aria-selected=true]")?.textContent;

/** Fresh mock state for each test, before it sets its own. */
function setup() {
  state.unlisted = {};
  state.lookupError = null;
  state.commands = [];
  state.fail = null;
  state.references = {};
  state.onAnswer = null;
  state.reply = null;
}

describe("WorkflowInbox", () => {
  it("answers only on confirm, stays put on failure, advances on success, and ends clear", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [run("a", "#1 Crash"), run("b", "#2 Slow")],
      questions: [question("a", 1), question("b", 2)],
    };
    state.commands = [];
    state.fail = "This question is no longer open";
    await using screen = await render(inbox({}));
    await expect.element(screen.getByText("a: bug or intended?")).toBeVisible();

    // A number arms the choice; nothing is sent until Enter.
    await userEvent.keyboard("1");
    expect(state.commands).toEqual([]);
    await expect.element(screen.getByText("Answer Bug? Press", { exact: false })).toBeVisible();

    // Escape leaves the filter. Holding it must not disarm the choice, which the last Enter sends.
    await userEvent.keyboard("/{Escape>2/}");

    // Enter leaves the filter. Holding it must not answer the armed question.
    await userEvent.keyboard("/{Enter>2/}");
    expect(state.commands).toEqual([]);

    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByText("This question is no longer open", { exact: false }))
      .toBeVisible();
    expect(selectedRow()).toContain("#1 Crash");

    state.fail = null;
    await userEvent.keyboard("1");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("b: bug or intended?")).toBeVisible();
    // The answered row keeps its place, showing what was said.
    expect(document.querySelector("[role=option]")?.textContent).toContain("Bug");

    await screen.getByRole("button", { name: /Intended/ }).click();
    await expect.element(screen.getByText("Queue clear.")).toBeVisible();
    expect(state.commands.map((command) => (command as { input: unknown }).input)).toEqual([
      { runId: "a", name: "triage", choice: "Bug" },
      { runId: "a", name: "triage", choice: "Bug" },
      { runId: "b", name: "triage", choice: "Intended" },
    ]);
  });

  it("moves with J on a non-Latin layout unless a shortcut is configured on the key", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [run("a", "#1 Crash"), run("b", "#2 Slow")],
      questions: [question("a", 1), question("b", 2)],
    };
    await using screen = await render(inbox({}));
    await expect.element(screen.getByText("a: bug or intended?")).toBeVisible();
    const press = (key: string, code: string) => {
      const event = new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true });
      (document.activeElement ?? document.body).dispatchEvent(event);
      return event.defaultPrevented;
    };

    // The J and K keys on a Russian layout.
    expect(press("о", "KeyJ")).toBe(true);
    await expect.element(screen.getByText("b: bug or intended?")).toBeVisible();
    expect(press("л", "KeyK")).toBe(true);
    await expect.element(screen.getByText("a: bug or intended?")).toBeVisible();
    // Caps Lock types another character, which is not the list's key.
    expect(press("О", "KeyJ")).toBe(false);

    const keybindings = compileResolvedKeybindingsConfig([{ key: "j", command: "thread.jump.1" }]);
    const get = appAtomRegistry.get.bind(appAtomRegistry);
    using _keybindings = vi
      .spyOn(appAtomRegistry, "get")
      .mockImplementation(((atom: Parameters<typeof get>[0]) =>
        atom === primaryServerKeybindingsAtom ? keybindings : get(atom)) as typeof get);
    expect(press("о", "KeyJ")).toBe(false);
    expect(selectedRow()).toContain("#1 Crash");
  });
});

describe("the runs of several servers", () => {
  it("answers on the server that asks, and keeps an offline server's runs readable", async () => {
    setup();
    await using _ = await desktop();
    const tower = EnvironmentId.make("tower");
    const cloud = EnvironmentId.make("cloud");
    // The same run id on both servers.
    const runs = (title: string) => ({
      workflows: [],
      runs: [run("a", title)],
      questions: [question("a", 1)],
    });
    const servers = [
      server(environmentId, "Laptop", runs("On the laptop")),
      server(tower, "Tower", runs("On the tower")),
      server(cloud, "Cloud", null, "loading"),
    ];
    await using screen = await render(
      inbox({ servers, selectedRun: { environmentId: tower, runId: "a" } }),
    );
    const options = screen.getByRole("option");
    await expect.element(options.first()).toBeVisible();
    expect(options.elements()).toHaveLength(2);
    expect(selectedRow()).toContain("On the tower");
    expect(selectedRow()).toContain("Tower");
    await expect.element(screen.getByText(/Still loading runs: .*Cloud/)).toBeVisible();

    await screen.getByRole("button", { name: /Intended/ }).click();
    await expect.poll(selectedRow).toContain("On the laptop");
    expect(state.commands).toEqual([
      { environmentId: tower, input: { runId: "a", name: "triage", choice: "Intended" } },
    ]);

    await screen.rerender(
      inbox({
        servers: [server(environmentId, "Laptop", runs("On the laptop"), "away"), servers[1]!],
        selectedRun: { environmentId: tower, runId: "a" },
      }),
    );
    await expect
      .element(screen.getByText(/Not connected, runs as last read: .*Laptop/))
      .toBeVisible();
    expect(selectedRow()).toContain("On the laptop");
    await expect.element(screen.getByRole("button", { name: /Intended/ })).toBeDisabled();
    // Its number key says no more than the button: nothing is armed that could not be sent.
    document.querySelector<HTMLElement>("[role=listbox]")!.focus();
    await userEvent.keyboard("1{Enter}");
    await expect
      .element(screen.getByText(/Laptop.* is not connected. You can answer when it reconnects./))
      .toBeVisible();
    expect(state.commands).toHaveLength(1);
  });
});

describe("a workflow run in the sidebar", () => {
  it("opens that run alone, marks its row and leaves the sidebar open", async () => {
    setup();
    await using _ = await desktop();
    const runs = [run("a", "#1 Crash"), run("b", "#2 Slow")];
    state.snapshot = { workflows: [], runs, questions: [question("a", 1)] };
    const root = createRootRoute({
      component: () => (
        <SidebarProvider defaultOpen>
          <Sidebar>
            <ul>
              <SidebarWorkflowShelf
                entries={runs.map((entry) => ({
                  key: JSON.stringify([environmentId, entry.runId]),
                  environmentId,
                  node: { run: entry, questions: [], children: [] },
                  run: entry,
                  agentWakes: [],
                  projectKey: undefined,
                }))}
                projectByKey={new Map()}
                timestampFormat={DEFAULT_CLIENT_SETTINGS.timestampFormat}
                expanded
                listsAll={false}
                onToggle={vi.fn()}
                onOpen={vi.fn()}
                className=""
              />
            </ul>
          </Sidebar>
          <Outlet />
        </SidebarProvider>
      ),
    });
    const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
    const { component, validateSearch } = WorkflowsRoute.options;
    const workflows = createRoute({
      getParentRoute: () => chat,
      path: "workflows",
      component: component!,
      validateSearch,
    });
    const router = createRouter({
      routeTree: root.addChildren([chat.addChildren([workflows])]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
      disableGlobalCatchBoundary: true,
    });
    // router: false because the test brings the real Workflows route.
    await using screen = await render(<RouterProvider router={router as never} />, {
      router: false,
    });
    const openRows = () =>
      [...document.querySelectorAll('[data-sidebar-row][aria-current="page"]')].map(
        (row) => row.textContent,
      );

    await screen.getByRole("link", { name: /#1 Crash/ }).click();
    await expect.element(screen.getByText("Run detail #1 Crash")).toBeVisible();
    expect(document.querySelector("[role=listbox]")).toBeNull();
    expect(openRows()).toEqual([expect.stringContaining("#1 Crash")]);
    const sidebarState = () =>
      document.querySelector('[data-slot="sidebar-wrapper"]')?.getAttribute("data-sidebar-state");
    expect(sidebarState()).toBe("expanded");

    // The page of all runs is its own stop, with its list and no run's row marked.
    await screen.getByRole("main").getByRole("link", { name: "All workflow runs" }).click();
    await expect.element(screen.getByRole("listbox", { name: "Runs" })).toBeVisible();
    expect(openRows()).toEqual(["All workflow runs"]);
    expect(sidebarState()).toBe("expanded");
  });
});
