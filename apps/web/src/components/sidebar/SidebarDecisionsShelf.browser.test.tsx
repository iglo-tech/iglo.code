import {
  type Decision,
  type DecisionId,
  type DecisionQueueSnapshot,
  EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { type Locator, page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SidebarDecisionsShelf } from "./SidebarDecisionsShelf";

const environmentId = EnvironmentId.make("studio");
const state = vi.hoisted(() => ({
  snapshot: null as unknown,
  canAnswer: true,
  listAtom: Symbol("decisionsList"),
  permissionAtom: Symbol("answerPermission"),
  answer: undefined as unknown as (input: unknown) => Promise<unknown>,
}));
state.answer = vi.fn(async () => ({ _tag: "Success", value: {} }));

vi.mock("../../state/decisions", () => ({ decisionsListAtom: () => state.listAtom }));
vi.mock("../../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/server")>();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      answerDecision: Object.assign(() => undefined, {
        permissionAtom: () => state.permissionAtom,
      }),
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => state.answer,
}));
vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useThreadShell: () => ({ title: "Refactor auth" }),
}));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, select?: (value: unknown) => unknown) => {
      if (atom === state.listAtom) {
        return [{ _tag: "Success", value: state.snapshot, waiting: false }];
      }
      if (atom === state.permissionAtom) return state.canAnswer;
      return (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, select);
    },
  };
});

const decision = (overrides: Partial<Decision>): Decision => ({
  id: "dec_open" as DecisionId,
  threadId: "thread-1" as ThreadId,
  projectId: "project-1" as ProjectId,
  question: "Which database should the cache use?",
  context: "Postgres is already running; SQLite needs no setup.",
  options: [
    { id: "pg", label: "Postgres", detail: "Shared with the app" },
    { id: "sqlite", label: "SQLite" },
  ],
  recommendedOptionId: "pg",
  defaultOptionId: "sqlite",
  createdAt: "2026-12-03T10:00:00.000Z",
  deadlineAt: "2099-01-01T00:00:00.000Z",
  status: "open",
  resolution: null,
  ...overrides,
});

const snapshot = (decisions: ReadonlyArray<Decision>): DecisionQueueSnapshot => ({
  limit: 5,
  openCount: decisions.filter((entry) => entry.status === "open").length,
  decisions,
});

const textOf = async (locator: Locator) => {
  await expect.element(locator).toBeInTheDocument();
  return locator.element().textContent ?? "";
};

const shelf = () => (
  <SidebarDecisionsShelf environmentIds={[environmentId]} onOpenThread={() => undefined} />
);

describe("SidebarDecisionsShelf", () => {
  it("renders nothing while the queue is empty", async () => {
    state.snapshot = snapshot([]);
    await using screen = await render(shelf());
    expect(screen.container.textContent).toBe("");
  });

  it("shows open decisions with count and limit, and answers with the chosen option", async () => {
    state.canAnswer = true;
    state.snapshot = snapshot([
      decision({}),
      decision({
        id: "dec_done" as DecisionId,
        question: "Ship on Friday?",
        status: "expired",
        resolution: {
          by: "deadline",
          optionId: "sqlite",
          text: null,
          at: "2026-12-03T10:05:00.000Z",
        },
      }),
    ]);
    await using screen = await render(shelf());
    const shelfElement = page.getByTestId("sidebar-decisions-shelf");
    expect(await textOf(shelfElement)).toMatch(/1\/5/);
    expect(await textOf(shelfElement)).toMatch(/Which database should the cache use\?/);
    expect(await textOf(shelfElement)).toMatch(/Refactor auth/);
    expect(screen.container.textContent).not.toContain("Ship on Friday?");

    await page.getByTestId("sidebar-decisions-history-toggle").click();
    expect(await textOf(shelfElement)).toMatch(/Ship on Friday\?/);
    expect(await textOf(shelfElement)).toMatch(/Default applied: SQLite/);

    await page.getByText("Which database should the cache use?").click();
    const dialog = page.getByTestId("decision-dialog");
    expect(await textOf(dialog)).toMatch(/Postgres is already running/);
    await expect
      .element(dialog.getByTestId("decision-option").first())
      .toHaveAttribute("data-recommended", "true");
    expect(await textOf(dialog)).toMatch(/Recommended/);
    expect(await textOf(dialog)).toMatch(/Default/);

    await dialog.getByRole("button", { name: /Postgres/ }).click();
    expect(state.answer).toHaveBeenCalledWith({
      environmentId,
      input: { decisionId: "dec_open", optionId: "pg" },
    });
  });

  it("disables answers for a client without permission", async () => {
    state.canAnswer = false;
    state.snapshot = snapshot([decision({})]);
    await using _screen = await render(shelf());
    await page.getByText("Which database should the cache use?").click();
    const dialog = page.getByTestId("decision-dialog");
    await expect.element(dialog.getByRole("button", { name: /Postgres/ })).toBeDisabled();
    expect(await textOf(dialog)).toMatch(/cannot answer decisions/);
  });
});
