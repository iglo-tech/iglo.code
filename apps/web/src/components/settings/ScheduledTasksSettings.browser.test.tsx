import { RegistryContext } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import {
  EnvironmentId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { createModelCapabilities } from "@t3tools/shared/model";
import { act, render } from "../../../test/render";
import { ScheduledTaskPage, ScheduledTasksSettings } from "./ScheduledTasksSettings";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { toastManager } from "../ui/toast";

const environmentId = EnvironmentId.make("laptop");
const projectId = ProjectId.make("project");
const otherProjectId = ProjectId.make("other-project");
const task: ScheduledTask = {
  id: ScheduledTaskId.make("nightly"),
  title: "Review issues",
  prompt: "Review open issues",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId,
  threadId: ThreadId.make("older-thread"),
  sendMode: "queue",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-09-17T00:00:00.000Z",
  updatedAt: "2026-09-17T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
};

// Stands in for the thread family read the editor makes when the shell lacks the bound thread.
const threadFamilyRead = {
  snapshotSequence: 1,
  threads: [
    {
      id: task.threadId,
      title: "Fix login bug",
      runtimeMode: "approval-required",
      interactionMode: "plan",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
    },
  ],
};

const taskReaders = vi.hoisted(() => new Set<() => void>());
const state = vi.hoisted(() => ({
  connected: true,
  pendingPhase: null as "connecting" | "connected" | null,
  tasksLoaded: true,
  remove: vi.fn(),
  enable: vi.fn(),
  taskRows: [] as ScheduledTask[],
  get tasks() {
    return this.taskRows;
  },
  set tasks(rows: ScheduledTask[]) {
    this.taskRows = rows;
    for (const notify of taskReaders) notify();
  },
  secondary: false,
  conditionalDelete: true,
  projectScoped: false,
  providers: null as unknown as Atom.Writable<ReadonlyArray<ServerProvider>>,
  settings: null as unknown as UnifiedSettings,
  upsert: vi.fn(),
}));
const secondaryId = EnvironmentId.make("secondary");
const permissions = new Map<string, Atom.Writable<boolean>>();
type TaskList = { readonly tasks: ReadonlyArray<ScheduledTask>; readonly timeZone: string };
// The list each machine streams when several are in scope; unset machines are still loading.
const taskLists = new Map<string, Atom.Writable<AsyncResult.AsyncResult<TaskList>>>();
function taskList(id: string) {
  const existing = taskLists.get(id);
  if (existing) return existing;
  const created = Atom.make<AsyncResult.AsyncResult<TaskList>>(AsyncResult.initial());
  taskLists.set(id, created);
  return created;
}

function setup() {
  state.connected = true;
  state.pendingPhase = null;
  state.tasksLoaded = true;
  state.remove.mockReset().mockReturnValue(Effect.succeed({ id: task.id }));
  state.enable.mockReset().mockReturnValue(Effect.succeed({ task }));
  state.tasks = [task];
  state.secondary = false;
  state.conditionalDelete = true;
  state.projectScoped = false;
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>([]);
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  state.upsert.mockReset().mockReturnValue(Effect.succeed({ task }));
  permissions.clear();
  taskLists.clear();
  permissions.set(environmentId, Atom.make(true));
  permissions.set(secondaryId, Atom.make(true));
  permissions.set("", Atom.make(false));
}

function secondaryEnvironment() {
  return { ...environment(), environmentId: secondaryId, label: "Secondary" };
}

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));

function environment() {
  return {
    environmentId,
    label: "Laptop",
    entry: { target: { _tag: "PrimaryConnectionTarget" } },
    connection: { phase: state.pendingPhase ?? (state.connected ? "connected" : "disconnected") },
    serverConfig: state.connected
      ? {
          environment: {
            platform: "linux",
            capabilities: {
              oneTimeSchedules: true,
              scheduledTaskBoundModels: true,
              scheduledTaskConditionalDelete: state.conditionalDelete,
              scheduledTaskThreadModes: state.secondary,
            },
          },
        }
      : null,
  };
}

vi.mock(import("./SettingsScopeContext"), async (original) => {
  const scope = () => {
    const entry = environment();
    return {
      scope: state.projectScoped
        ? {
            kind: "project",
            label: "Project",
            members: [{ id: projectId, environmentId }],
            environmentIds: [environmentId],
          }
        : { kind: "all", label: "All", members: [], environmentIds: [environmentId] },
      environments: state.secondary ? [entry, secondaryEnvironment()] : [entry],
      connectedEnvironments: state.connected
        ? state.secondary
          ? [entry, secondaryEnvironment()]
          : [entry]
        : [],
      environment: entry,
      target: null,
      targets: [],
    };
  };
  return {
    ...(await original()),
    useSettingsScope: scope as never,
  };
});
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();

  return {
    ...actual,
    providersIgnoringCheckedAtAtom: (() => state.providers) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      deleteScheduledTask: {
        ...actual.serverEnvironment.deleteScheduledTask,
        run: state.remove,
        permissionAtom: (id: string | null) => permissions.get(id ?? "")!,
      },
      setScheduledTaskEnabled: {
        ...actual.serverEnvironment.setScheduledTaskEnabled,
        run: state.enable,
      },
      scheduledTasksLive: (({ environmentId }: { environmentId: string }) =>
        taskList(environmentId)) as never,
      upsertScheduledTask: {
        ...actual.serverEnvironment.upsertScheduledTask,
        run: state.upsert,
        permissionAtom: (id: string | null) => permissions.get(id ?? "")!,
      },
    },
  };
});
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    threadFamilies: { ...actual.threadFamilies, familyAtom: (() => threadFamilyRead) as never },
  };
});
function subscribeToTasks(notify: () => void) {
  taskReaders.add(notify);
  return () => void taskReaders.delete(notify);
}
// Mirrors the real query: a null request (disconnected environment) has no data, and a changed
// list re-renders its readers.
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((request: unknown) => {
    const tasks = useSyncExternalStore(subscribeToTasks, () => state.tasks);
    return {
      data:
        request === null || request === threadFamilyRead
          ? request
          : { tasks: state.tasksLoaded ? tasks : [] },
      error: null,
      isPending: false,
      refresh: vi.fn(),
    };
  }) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: state.secondary ? [environment(), secondaryEnvironment()] : [environment()],
  })) as never,
  useEnvironment: ((id: EnvironmentId) =>
    id === secondaryId ? secondaryEnvironment() : environment()) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [
    { id: projectId, environmentId, title: "Project", workspaceRoot: "/repo" },
    { id: otherProjectId, environmentId, title: "Other project", workspaceRoot: "/other" },
    {
      id: "destination",
      environmentId: secondaryId,
      title: "Destination project",
      workspaceRoot: "/destination",
    },
  ]) as never,
}));
// Most cases register no providers; a save still needs a model to send.
vi.mock(import("@t3tools/client-runtime/scheduled-task-model"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    scheduledTaskDefaultModel: (...args: Parameters<typeof actual.scheduledTaskDefaultModel>) =>
      actual.scheduledTaskDefaultModel(...args) ?? task.modelSelection,
  };
});
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => state.settings) as never,
}));

function setupEffortTask() {
  setup();
  const selection = {
    ...task.modelSelection,
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  state.tasks = [{ ...task, threadId: null, modelSelection: selection }];
  state.settings = { ...DEFAULT_UNIFIED_SETTINGS, defaultModelSelection: selection };
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>([
    {
      instanceId: selection.instanceId,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-03T00:00:00.000Z",
      models: [
        {
          slug: selection.model,
          name: "GPT-5.4",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning effort",
                type: "select",
                options: [
                  { id: "low", label: "Low", isDefault: true },
                  { id: "high", label: "High" },
                ],
                currentValue: "low",
              },
            ],
          }),
        },
        { slug: "plain", name: "Plain model", isCustom: false, capabilities: null },
        { slug: "gpt-5.5", name: "Bound model", isCustom: false, capabilities: null },
      ],
      skills: [],
      slashCommands: [],
    },
  ]);
  return selection;
}

async function fillTitleAndPrompt() {
  await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Effort task");
  await userEvent.fill(page.getByRole("textbox", { name: "Prompt", exact: true }), "Review issues");
}

describe("ScheduledTasksSettings", () => {
  it("only deletes a scheduled task after confirmation, including after cancelling", async () => {
    setup();
    await using screen = await render(
      <>
        <ScheduledTasksSettings />
        <ConfirmDialogHost />
      </>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Actions for Review issues" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    expect(state.remove).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    expect(state.remove).not.toHaveBeenCalled();
    await expect
      .element(screen.getByRole("button", { name: "Actions for Review issues" }))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Actions for Review issues" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await userEvent.click(page.getByRole("button", { name: "Confirm", exact: true }));
    await vi.waitFor(() =>
      expect(state.remove).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { id: task.id },
      }),
    );
  });

  it("keeps model options when the same model is reselected on a new task", async () => {
    const selection = setupEffortTask();
    await using screen = await render(<ScheduledTasksSettings />);
    await screen.getByRole("button", { name: "New task" }).click();
    await page.getByRole("combobox", { name: "Workspace" }).click();
    await page.getByRole("option", { name: "Use the project checkout" }).click();
    await fillTitleAndPrompt();
    await page.getByRole("button", { name: "Model: GPT-5.4", exact: true }).click();
    await page.getByRole("option", { name: /GPT-5.4/ }).click();
    await expect.element(page.getByRole("button", { name: "High", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Create task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({ modelSelection: selection }),
      }),
    );
  });

  it("saves a changed effort and drops options when switching models", async () => {
    const selection = setupEffortTask();
    await using screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await fillTitleAndPrompt();
    await page.getByRole("button", { name: "High", exact: true }).click();
    await page.getByRole("menuitemradio", { name: /^Low/ }).click();
    await expect.element(page.getByRole("button", { name: "Low", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          modelSelection: {
            ...selection,
            options: expect.arrayContaining([{ id: "reasoningEffort", value: "low" }]),
          },
        }),
      }),
    );

    await screen.rerender(<ScheduledTasksSettings />);
    await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);
    await page.getByRole("button", { name: "Model: GPT-5.4", exact: true }).click();
    await page.getByRole("option", { name: /Plain model/ }).click();
    expect(page.getByRole("button", { name: "High", exact: true }).query()).toBeNull();
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          modelSelection: { instanceId: selection.instanceId, model: "plain" },
        }),
      }),
    );
  });
  it("shows a bound task's thread model and asks to switch the thread only when one is picked", async () => {
    setupEffortTask();
    state.tasks = [task];
    await using screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    const lastInput = () => state.upsert.mock.lastCall?.[1].input;
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() => expect(lastInput()?.threadId).toBe(task.threadId));
    expect(lastInput()?.applyModelToThread).toBeUndefined();

    await screen.rerender(<ScheduledTasksSettings />);
    await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);
    await page.getByRole("button", { name: "Model: Bound model", exact: true }).click();
    await page.getByRole("option", { name: /Plain model/ }).click();
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(lastInput()).toMatchObject({
        threadId: task.threadId,
        modelSelection: { instanceId: task.modelSelection.instanceId, model: "plain" },
        applyModelToThread: true,
      }),
    );
  });

  it.each([
    { runs: "in new threads", threadId: null, hidden: "gpt-5.4", name: "Model: GPT-5.4" },
    {
      runs: "in one thread",
      threadId: task.threadId,
      hidden: "gpt-5.5",
      name: "Model: Bound model",
    },
  ])("names the hidden model of a task that runs $runs", async ({ threadId, hidden, name }) => {
    const selection = setupEffortTask();
    state.tasks = [{ ...task, threadId, modelSelection: selection }];
    state.settings = {
      ...state.settings,
      providerModelPreferences: {
        [selection.instanceId]: { hiddenModels: [hidden], modelOrder: [] },
      },
    };
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await expect.element(page.getByRole("button", { name: "Save task" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name, exact: true }), { timeout: 3_000 })
      .toBeVisible();
  });

  it("keeps changes another client saved while the form was open", async () => {
    setupEffortTask();
    await using screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "New title");
    const live = { ...state.tasks[0]!, prompt: "Prompt from another client", enabled: false };
    state.tasks = [live];
    await screen.rerender(
      <ScheduledTasksSettings environmentId={environmentId} taskId={task.id} />,
    );
    // Any task's run sends the whole list again.
    state.tasks = [{ ...live }];
    await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() => expect(state.upsert).toHaveBeenCalledOnce());
    // Fields left out of the request keep their stored value.
    expect({ ...live, ...state.upsert.mock.lastCall?.[1].input }).toMatchObject({
      title: "New title",
      prompt: live.prompt,
      enabled: false,
    });
  });

  it("saves a task another client moved out of the project Settings shows", async () => {
    setupEffortTask();
    state.projectScoped = true;
    await using screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await expect.element(page.getByLabelText("Project", { exact: true })).toBeVisible();
    state.tasks = [{ ...state.tasks[0]!, projectId: otherProjectId }];
    await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "New title");
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({ title: "New title", projectId: otherProjectId }),
      }),
    );
  });

  it("follows a schedule type another client saved after a look at Once", async () => {
    setupEffortTask();
    const daily = {
      ...state.tasks[0]!,
      schedule: { type: "fixed_time", timeOfDay: "09:00" },
    } as const;
    state.tasks = [daily];
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await page.getByRole("button", { name: "Once", exact: true }).click();
    await page.getByRole("button", { name: "At a time", exact: true }).click();
    const schedule = { type: "interval", everyMs: 7_200_000 } as const;
    await act(() => {
      state.tasks = [{ ...daily, schedule }];
    });
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "New title");
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() => expect(state.upsert).toHaveBeenCalledOnce());
    expect(state.upsert.mock.lastCall?.[1].input).toMatchObject({ title: "New title", schedule });
  });

  it("keeps the opening name typed again after another client renamed the task", async () => {
    setupEffortTask();
    const opened = { ...state.tasks[0]!, title: "Daily summary" };
    state.tasks = [opened];
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    const name = page.getByRole("textbox", { name: "Name" });
    await userEvent.fill(name, "Team summary");
    const live = { ...opened, title: "Morning report" };
    await act(() => {
      state.tasks = [live];
    });
    await userEvent.fill(name, "Daily summary");
    // Any task's run sends the whole list again.
    await act(() => {
      state.tasks = [{ ...live }];
    });
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() => expect(state.upsert).toHaveBeenCalledOnce());
    expect(state.upsert.mock.lastCall?.[1].input).toMatchObject({ title: "Daily summary" });
  });

  it("shows loading instead of disconnected while a machine's config is pending", async () => {
    setup();
    state.connected = false;
    await using screen = await render(<ScheduledTasksSettings />);
    for (const phase of ["connecting", "connected"] as const) {
      state.pendingPhase = phase;
      await screen.rerender(<ScheduledTasksSettings key={phase} />);
      await expect
        .element(screen.getByRole("status", { name: "Loading scheduled tasks…" }))
        .toBeVisible();
      await expect.element(screen.getByText("Environment disconnected")).not.toBeInTheDocument();
    }
    state.secondary = true;
    await screen.rerender(<ScheduledTasksSettings key="multi" />);
    await expect.element(screen.getByText(/Not connected/)).not.toBeInTheDocument();
    state.pendingPhase = null;
    await screen.rerender(<ScheduledTasksSettings key="disconnected" />);
    await expect.element(screen.getByText(/Not connected: Laptop/)).toBeVisible();
  });

  it("creates on a permitted secondary and reacts to permission changes", async () => {
    setup();
    state.secondary = true;
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    registry.set(permissions.get(environmentId)!, false);
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ScheduledTasksSettings />
      </RegistryContext.Provider>,
    );
    const create = screen.getByRole("button", { name: "New task" });
    await expect.element(create).toBeEnabled();
    await act(() => registry.set(permissions.get(secondaryId)!, false));
    await expect.element(create).toBeDisabled();
    await act(() => registry.set(permissions.get(secondaryId)!, true));
    await expect.element(create).toBeEnabled();
    await create.click();
    await expect.element(page.getByLabelText("Runs on")).toHaveTextContent("Secondary");
  });

  it.each([true, false])(
    "moves a task only when the source supports conditional deletion (%s)",
    async (supported) => {
      setup();
      state.secondary = true;
      const id = ScheduledTaskId.make("moved");
      state.upsert.mockReturnValue(
        Effect.succeed({
          task: {
            ...task,
            id,
            enabled: false,
            threadId: null,
            projectId: ProjectId.make("destination"),
          },
        }),
      );
      state.conditionalDelete = supported;
      await using screen = await render(<ScheduledTasksSettings taskId={task.id} />);
      // The open form follows an edit from another client, so the move must too.
      const updatedAt = "2026-08-01T00:00:00.000Z";
      state.tasks = [{ ...task, updatedAt }];
      await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);
      await page.getByLabelText("Runs on").click();
      await page.getByRole("option", { name: /Secondary/ }).click();
      const save = page.getByRole("button", { name: "Save task" });
      await expect.element(save).toBeDisabled();
      await page.getByRole("combobox", { name: "Project", exact: true }).click();
      await page.getByRole("option", { name: "Destination project" }).click();
      await page.getByRole("combobox", { name: "Workspace" }).click();
      await page.getByRole("option", { name: "Use the project checkout" }).click();
      if (!supported) {
        await expect.element(page.getByText("Update iglo.code on Laptop")).toBeVisible();
        await expect.element(save).toBeDisabled();
        return;
      }
      await save.click();
      await vi.waitFor(() =>
        expect(state.enable).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
          environmentId: secondaryId,
          input: { id, enabled: true },
        }),
      );
      expect(state.upsert).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId: secondaryId,
        input: expect.objectContaining({
          projectId: "destination",
          enabled: false,
          threadId: null,
          prompt: task.prompt,
          runtimeMode: "approval-required",
          interactionMode: "plan",
        }),
      });
      expect(state.upsert.mock.lastCall?.[1].input).not.toHaveProperty("id");
      expect(state.remove).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { id: task.id, expectedUpdatedAt: updatedAt },
      });
      expect(state.upsert).toHaveBeenCalledBefore(state.remove);
      expect(state.remove).toHaveBeenCalledBefore(state.enable);
    },
  );

  it("keeps a task page's unsaved edits across a disconnect and saves them once reconnected", async () => {
    setup();
    const view = () => <ScheduledTaskPage environmentId={environmentId} taskId={task.id} />;
    await using screen = await render(view());
    const name = page.getByRole("textbox", { name: "Name" });
    const save = page.getByRole("button", { name: "Save task" });
    await expect.element(name).toHaveValue("Review issues");
    await userEvent.fill(name, "Review stale issues");

    state.connected = false;
    await screen.rerender(view());
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent(
        "Laptop is disconnected. Your edits are kept and can be saved once it reconnects.",
      );
    await expect.element(name).toHaveValue("Review stale issues");
    await expect.element(save).toBeDisabled();

    state.connected = true;
    await screen.rerender(view());
    await expect.element(page.getByRole("status")).not.toBeInTheDocument();
    await expect.element(save).toBeEnabled();

    // The save response arrives before the live list shows the saved task.
    using toast = vi.spyOn(toastManager, "add");
    await save.click();
    await vi.waitFor(() => expect(toast).toHaveBeenCalled());
    await act(() => {});
    expect(state.upsert).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      environmentId,
      input: expect.objectContaining({ id: task.id, title: "Review stale issues" }),
    });
    expect(name.element()).toHaveProperty("value", "Review stale issues");

    state.tasks = [
      {
        ...task,
        title: "Review stale issues",
        updatedAt: "2026-09-18T00:00:00.000Z",
      },
    ];
    await screen.rerender(view());
    await expect.element(name).toHaveValue("Review stale issues");
    await expect.element(save).toBeEnabled();
  });

  it.each([
    {
      name: "opened while disconnected",
      connected: false,
      status: "Reconnect Laptop to view this task.",
    },
    { name: "deleted", connected: true, status: "This task was deleted." },
  ])("explains a task page with no task to show: $name", async ({ connected, status }) => {
    setup();
    state.connected = connected;
    state.tasks = connected ? [] : [task];
    await using _screen = await render(
      <ScheduledTaskPage environmentId={environmentId} taskId={task.id} />,
    );
    await expect.element(page.getByRole("status")).toHaveTextContent(status);
    await expect.element(page.getByRole("textbox", { name: "Name" })).not.toBeInTheDocument();
  });
});
