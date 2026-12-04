import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  type ForkRouterCandidate,
  type ForkRouterPreviewResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";

type CommandId = "preview" | "send" | "move";
const commands = vi.hoisted(() => ({ preview: vi.fn(), send: vi.fn(), move: vi.fn() }));
const shells = vi.hoisted(() => ({ value: [] as Array<unknown> }));

vi.mock(import("../../state/forkRouter"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const command = (id: CommandId) => ({ id, permissionAtom: () => allowed });
  return {
    ...(await original()),
    forkRouterEnvironment: {
      preview: command("preview"),
      send: command("send"),
      move: command("move"),
    } as never,
    forkRouterMovesAtom: (() => allowed) as never,
  };
});
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: { readonly id: CommandId }) => commands[command.id]) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useThreadShell: (() => null) as never,
  useThreadShells: (() => shells.value) as never,
}));

import { openForkRouter, useForkRouterDialog } from "../../state/forkRouter";
import { ForkRouterDialogHost } from "./ForkRouterDialog";

const environmentId = EnvironmentId.make("environment-1");
const projectId = ProjectId.make("project-1");
const loginTopic: ForkRouterCandidate = {
  role: "builder",
  target: { type: "thread", threadId: ThreadId.make("thread-login") },
  title: "Fix login",
  projectTitle: "App",
  confidence: 0.82,
};
const newTopic: ForkRouterCandidate = {
  role: "builder",
  target: { type: "new", role: "builder", projectId },
  title: "",
  projectTitle: "App",
  confidence: 0.4,
};
const preview = (overrides: Partial<ForkRouterPreviewResult>): ForkRouterPreviewResult => ({
  decision: "route",
  method: "classifier",
  classifier: "model",
  confidence: 0.82,
  threshold: 0.7,
  candidates: [loginTopic, newTopic],
  reason: { code: "continues_topic", role: "builder", topic: "Fix login" },
  ...overrides,
});
const success = (value: unknown) => Promise.resolve({ _tag: "Success", value });
const failure = (message: string) =>
  Promise.resolve({ _tag: "Failure", cause: Cause.fail(new Error(message)) });

function resetRouter(): Disposable {
  return {
    [Symbol.dispose]() {
      useForkRouterDialog.setState({ request: null });
      for (const command of Object.values(commands)) command.mockReset();
      shells.value = [];
    },
  };
}

async function typeAndRoute(text: string) {
  await page.getByRole("textbox", { name: "Message" }).fill(text);
  await userEvent.keyboard("{Enter}");
}

describe("ForkRouterDialog", () => {
  it("sends a confident route at once and shows role, topic and confidence", async () => {
    using _reset = resetRouter();
    commands.preview.mockReturnValue(success(preview({})));
    commands.send.mockReturnValue(
      success({
        threadId: ThreadId.make("thread-login"),
        messageId: MessageId.make("message-1"),
        createdThread: false,
      }),
    );
    await using _screen = await render(<ForkRouterDialogHost />);
    await act(() => openForkRouter({ environmentId }));

    await typeAndRoute("Login still fails on Safari");

    await expect.element(page.getByRole("button", { name: "Open topic" })).toBeVisible();
    const notice = document.querySelector("[data-fork-router-sent]")?.textContent ?? "";
    expect(notice).toMatch(/builder.*Fix login.*82%/);
    expect(commands.send).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId,
        input: expect.objectContaining({
          text: "Login still fails on Safari",
          target: loginTopic.target,
          routing: { method: "classifier", classifier: "model", confidence: 0.82 },
        }),
      }),
    );
    await expect.element(page.getByRole("button", { name: "Wrong topic? Move…" })).toBeVisible();
  });

  it("keeps the message id when the user sends again after an error", async () => {
    using _reset = resetRouter();
    commands.preview.mockReturnValue(success(preview({})));
    commands.send.mockReturnValueOnce(failure("Socket closed")).mockReturnValueOnce(
      success({
        threadId: ThreadId.make("thread-login"),
        messageId: MessageId.make("message-1"),
        createdThread: false,
      }),
    );
    await using _screen = await render(<ForkRouterDialogHost />);
    await act(() => openForkRouter({ environmentId }));

    await typeAndRoute("Login still fails on Safari");
    await expect.element(page.getByRole("alert")).toHaveTextContent("Socket closed");
    await page.getByRole("textbox", { name: "Message" }).click();
    await userEvent.keyboard("{Enter}");

    await expect.element(page.getByRole("button", { name: "Open topic" })).toBeVisible();
    const [first, second] = commands.send.mock.calls.map(([call]) => call.input.messageId);
    expect(first).toBeDefined();
    expect(second).toBe(first);
  });

  it("asks below the threshold and records the user's pick as a choice", async () => {
    using _reset = resetRouter();
    commands.preview.mockReturnValue(
      success(
        preview({
          decision: "choose",
          confidence: 0.4,
          reason: { code: "below_threshold", role: "builder" },
        }),
      ),
    );
    commands.send.mockReturnValue(
      success({
        threadId: ThreadId.make("thread:router:new"),
        messageId: MessageId.make("message-1"),
        createdThread: true,
      }),
    );
    await using _screen = await render(<ForkRouterDialogHost />);
    await act(() => openForkRouter({ environmentId, role: "builder" }));

    await typeAndRoute("Add a dark mode toggle");

    await expect
      .element(page.getByText("The classifier is 40% sure. Pick where it goes."))
      .toBeVisible();
    expect(commands.preview).toHaveBeenCalledWith({
      environmentId,
      input: { text: "Add a dark mode toggle", role: "builder" },
    });
    expect(commands.send).not.toHaveBeenCalled();
    await page.getByRole("button", { name: /New topic in App/ }).click();

    await expect.element(page.getByRole("status").filter({ hasText: "builder" })).toBeVisible();
    expect(commands.send).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          target: newTopic.target,
          routing: { method: "choice", classifier: "model", confidence: 0.4 },
        }),
      }),
    );
  });

  it("moves a message only where the user picks after finding topics, never back to its own topic", async () => {
    using _reset = resetRouter();
    const source = ThreadId.make("thread-login");
    commands.preview.mockReturnValue(success(preview({})));
    commands.move.mockReturnValue(
      success({
        threadId: ThreadId.make("thread:router:new"),
        messageId: MessageId.make("message:router-move:1"),
        createdThread: true,
        attachmentsLeft: 0,
      }),
    );
    await using _screen = await render(<ForkRouterDialogHost />);
    await act(() =>
      openForkRouter({
        environmentId,
        role: "builder",
        move: { threadId: source, messageId: MessageId.make("message-1"), text: "Add dark mode" },
      }),
    );

    expect(commands.preview).not.toHaveBeenCalled();
    await page.getByRole("textbox", { name: "Message" }).click();
    await userEvent.keyboard("{Enter}");

    const choices = page.getByRole("list", { name: "Where it can go" });
    await expect.element(choices.getByRole("button", { name: /New topic in App/ })).toBeVisible();
    await expect.element(choices.getByText("Fix login")).not.toBeInTheDocument();
    expect(commands.move).not.toHaveBeenCalled();

    await choices.getByRole("button", { name: /New topic in App/ }).click();
    await vi.waitFor(() => expect(useForkRouterDialog.getState().request).toBeNull());
    expect(commands.move).toHaveBeenCalledWith({
      environmentId,
      input: { threadId: source, messageId: MessageId.make("message-1"), target: newTopic.target },
    });
  });

  it("lists open topics grouped by agent before the user types", async () => {
    using _reset = resetRouter();
    shells.value = [
      {
        environmentId,
        id: ThreadId.make("thread-login"),
        title: "Fix login",
        agentRole: "builder",
        updatedAt: "2026-12-01T00:00:00.000Z",
        archivedAt: null,
      },
    ];
    await using _screen = await render(<ForkRouterDialogHost />);
    await act(() => openForkRouter({ environmentId }));

    const topics = page.getByRole("region", { name: "Topics by agent" });
    await expect.element(topics.getByText("builder")).toBeVisible();
    await expect.element(topics.getByRole("button", { name: "Fix login" })).toBeVisible();
  });
});
