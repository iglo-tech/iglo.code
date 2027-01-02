import { RegistryContext } from "@effect/atom-react";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { MemoryEnvironmentStatus } from "@t3tools/contracts/memory";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";

const state = vi.hoisted(() => ({
  supported: true,
  settings: null as unknown as ServerSettings,
  status: null as unknown as MemoryEnvironmentStatus,
  initialized: false,
  scopes: new Set<string>(),
  others: [] as Array<{ environmentId: string; label: string; phase: string; memory: boolean }>,
  config: null as unknown,
  permissions: { manage: null as unknown, init: null as unknown },
  scope: { kind: "environment" } as { kind: "environment" | "project" },
  updateSettings: vi.fn(),
  install: vi.fn(),
  initProject: vi.fn(),
}));

const ENVIRONMENT_ID = "env-local";

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make<unknown>(null).pipe(Atom.keepAlive);
  state.config = config;
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => config) as never,
      settingsValueAtom: (() =>
        Atom.map(
          config,
          (value) => (value as { settings?: unknown } | null)?.settings ?? null,
        )) as never,
      updateSettings: { ...actual.serverEnvironment.updateSettings, label: "update-settings" },
    } as never,
  };
});
vi.mock(import("../../state/memory"), async () => {
  const { Atom } = await import("effect/reactivity");
  const manage = Atom.make(true).pipe(Atom.keepAlive);
  const init = Atom.make(true).pipe(Atom.keepAlive);
  state.permissions = { manage, init };
  const command = (label: string, permission: unknown) => ({
    label,
    permissionAtom: () => permission,
  });
  return {
    memoryEnvironment: {
      status: ((target: { environmentId: string }) => `status:${target.environmentId}`) as never,
      projectStatus: (() => "project-status") as never,
      install: command("memory-install", manage),
      update: command("memory-update", manage),
      remove: command("memory-remove", manage),
      cancelInstall: command("memory-cancel", manage),
      initProject: command("memory-init", init),
    } as never,
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => ({
    data:
      query === `status:${ENVIRONMENT_ID}`
        ? state.status
        : typeof query === "string" && query.startsWith("status:")
          ? { ...state.status, keySource: "cloudSpeech" }
          : query === "project-status"
            ? { initialized: state.initialized }
            : null,
    error: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../state/session"), async (original) => {
  const has = (_environmentId: string | null, scope: string) => state.scopes.has(scope);
  return {
    ...(await original()),
    useEnvironmentScope: has as never,
    readEnvironmentScope: has as never,
    useEnvironmentsWithScope: ((
      environments: ReadonlyArray<{ environmentId: string }>,
      scope: string,
    ) =>
      new Set(
        state.scopes.has(scope) ? environments.map((item) => item.environmentId) : [],
      )) as never,
  };
});
vi.mock("../../state/settingsWriter", () => ({
  saveEnvironmentSettings: (environmentId: unknown, patch: unknown) =>
    state.updateSettings({ environmentId, input: { patch } }),
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label?: string }) =>
    ({
      "update-settings": state.updateSettings,
      "memory-install": state.install,
      "memory-init": state.initProject,
    })[command.label ?? ""] ?? vi.fn(async () => AsyncResult.success(undefined))) as never,
}));
function presentation(environmentId: string, label: string, phase: string, memory: boolean) {
  return {
    environmentId,
    label,
    connection: { phase },
    serverConfig: {
      environment: { capabilities: { memory } },
      settings: state.settings,
    },
  };
}
const local = () => presentation(ENVIRONMENT_ID, "MacBook", "connected", state.supported);
vi.mock(import("./SettingsScopeContext"), async (original) => {
  const value = () => ({
    scope:
      state.scope.kind === "project"
        ? {
            kind: "project",
            environmentIds: [ENVIRONMENT_ID],
            members: [{ id: "project-web", environmentId: ENVIRONMENT_ID }],
          }
        : { kind: "environment", environmentIds: [ENVIRONMENT_ID] },
    environment: local(),
    environments: [local()],
    connectedEnvironments: [local()],
    targets: [],
    singleEnvironment: true,
  });
  return {
    ...(await original()),
    useSettingsScope: value as never,
    useOptionalSettingsScope: value as never,
  };
});
vi.mock(import("../../state/environments"), async (original) => {
  const all = () => [
    local(),
    ...state.others.map((other) =>
      presentation(other.environmentId, other.label, other.phase, other.memory),
    ),
  ];
  return {
    ...(await original()),
    useEnvironments: (() => ({ environments: all(), isReady: true })) as never,
    useEnvironment: ((id: string | null) =>
      all().find((environment) => environment.environmentId === id) ?? null) as never,
    usePrimaryEnvironmentId: (() => ENVIRONMENT_ID) as never,
    usePrimaryEnvironment: (() => local()) as never,
  };
});
// The scope picker reads project groups this test does not build.
vi.mock(import("./SettingsScopeSentence"), async (original) => ({
  ...(await original()),
  SettingsScopeSentence: (() => null) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [
    {
      environmentId: ENVIRONMENT_ID,
      id: "project-web",
      title: "iglo.code",
      workspaceRoot: "/Users/me/iglo.code",
    },
  ]) as never,
  useServerConfigs: (() => new Map()) as never,
}));

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { MemorySettingsPanel } from "./MemorySettingsPanel";
import { SettingsRow } from "./settingsLayout";

function status(
  overrides: Partial<MemoryEnvironmentStatus["install"]> = {},
): MemoryEnvironmentStatus {
  return {
    enabled: true,
    binary: {
      source: "managed",
      path: "/Users/me/.iglo.code/tools/iglo.memory/0.2.0/iglo.memory",
      version: "0.2.0",
      compatible: true,
    },
    keySource: "own",
    lastError: null,
    install: {
      managed: true,
      state: "installed",
      phase: null,
      version: "0.2.0",
      latestVersion: "0.2.1",
      updateAvailable: true,
      downloadedBytes: 0,
      totalBytes: null,
      platform: { target: "darwin-arm64", unsupportedReason: null },
      lastError: null,
      ...overrides,
    },
  };
}

async function setup(options?: {
  readonly supported?: boolean;
  readonly scopes?: ReadonlyArray<string>;
  readonly status?: MemoryEnvironmentStatus;
  readonly initialized?: boolean;
  readonly scope?: "environment" | "project";
}) {
  state.scope = { kind: options?.scope ?? "environment" };
  state.supported = options?.supported ?? true;
  state.settings = {
    ...DEFAULT_SERVER_SETTINGS,
    memory: { ...DEFAULT_SERVER_SETTINGS.memory, openrouterApiKey: "••••••" },
  };
  state.status = options?.status ?? status();
  state.initialized = options?.initialized ?? true;
  state.scopes = new Set(
    options?.scopes ?? [
      "settings:write",
      "providers:manage",
      "filesystem:write",
      "orchestration:read",
    ],
  );
  state.others = [
    { environmentId: "env-vps", label: "workhorse-01", phase: "connected", memory: true },
    { environmentId: "env-old", label: "old-mini", phase: "connected", memory: false },
    { environmentId: "env-off", label: "studio", phase: "offline", memory: true },
  ];
  state.updateSettings.mockReset().mockResolvedValue(AsyncResult.success(state.settings));
  state.install.mockReset().mockResolvedValue(AsyncResult.success(state.status));
  state.initProject.mockReset().mockResolvedValue(
    AsyncResult.success({
      project: "iglo.code",
      files: [".agent/memory.json", ".agent/knowledge/.gitkeep"],
    }),
  );
  await act(() => {
    appAtomRegistry.set(
      state.config as never,
      {
        environment: { capabilities: { memory: state.supported } },
        settings: state.settings,
      } as never,
    );
    appAtomRegistry.set(
      state.permissions.manage as never,
      state.scopes.has("providers:manage") as never,
    );
    appAtomRegistry.set(
      state.permissions.init as never,
      state.scopes.has("filesystem:write") as never,
    );
  });
}

const panel = (
  <RegistryContext.Provider value={appAtomRegistry}>
    <MemorySettingsPanel />
  </RegistryContext.Provider>
);

const saved = (memory: Record<string, unknown>) => ({
  environmentId: ENVIRONMENT_ID,
  input: { patch: { memory } },
});

describe("MemorySettingsPanel", () => {
  it("saves only the memory key that changed", async () => {
    await setup();
    await using _screen = await render(panel);

    await userEvent.click(page.getByRole("switch", { name: "Use memory" }));
    expect(state.updateSettings).toHaveBeenCalledWith(saved({ enabled: false }));

    await userEvent.click(page.getByRole("switch", { name: "Use Cloud speech key" }));
    expect(state.updateSettings).toHaveBeenLastCalledWith(saved({ keySource: "cloudSpeech" }));
  });

  it("saves environment-wide memory settings while a project is selected", async () => {
    await setup({ scope: "project" });
    await using _screen = await render(panel);

    await userEvent.click(page.getByRole("switch", { name: "Use memory" }));
    expect(state.updateSettings).toHaveBeenCalledWith(saved({ enabled: false }));

    await userEvent.click(page.getByRole("switch", { name: "Install and update automatically" }));
    expect(state.updateSettings).toHaveBeenLastCalledWith(saved({ managedInstall: false }));
  });

  it("keeps environment-wide rows that save through the picked scope locked in a project", async () => {
    await setup({ scope: "project" });
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SettingsRow title="Compact idle threads" serverScoped control={<button>Compact</button>} />
      </RegistryContext.Provider>,
    );

    expect(screen.container.querySelector("[inert] button")?.textContent).toBe("Compact");
  });

  it("shows the environment's last CLI error and an unknown version, with no reinstall note for a PATH binary", async () => {
    await setup({
      status: {
        ...status({ state: "notInstalled", version: null, updateAvailable: false }),
        binary: {
          source: "path",
          path: "/usr/local/bin/iglo.memory",
          version: null,
          compatible: false,
        },
        lastError: { code: "API_KEY_REJECTED", message: "OpenRouter rejected the API key." },
      },
    });
    await using _screen = await render(panel);

    // The other environments here share this status, so their rows repeat it after this one.
    await expect.element(page.getByText("OpenRouter rejected the API key.").first()).toBeVisible();
    await expect.element(page.getByText("Unknown version")).toBeVisible();
    await expect.element(page.getByText("Memory needs iglo.memory 0.2.0 or newer.")).toBeVisible();
    await expect
      .element(page.getByText(/installs it again on its next start or daily check/))
      .not.toBeInTheDocument();
  });

  it("sets up a project without .agent/memory.json and names the files to commit", async () => {
    await setup({ initialized: false });
    await using _screen = await render(panel);

    await userEvent.click(page.getByRole("switch", { name: "Memory for iglo.code" }));
    expect(state.initProject).toHaveBeenCalledWith({
      environmentId: ENVIRONMENT_ID,
      input: { projectId: ProjectId.make("project-web") },
    });
    // Not disabled by an override, so the settings write is skipped.
    expect(state.updateSettings).not.toHaveBeenCalled();
    await expect
      .element(page.getByText("Commit these files: .agent/memory.json, .agent/knowledge/.gitkeep"))
      .toBeVisible();
  });

  it("keeps install and project set-up out of reach without their permissions", async () => {
    await setup({
      initialized: false,
      scopes: ["settings:write", "orchestration:read"],
      status: status({ state: "notInstalled", version: null, updateAvailable: false }),
    });
    await using _screen = await render(panel);

    const installButton = page.getByRole("button", { name: "Install", exact: true });
    await expect.element(installButton).toBeInTheDocument();
    expect(installButton.element().closest("[inert]")).not.toBeNull();
    await expect.element(page.getByRole("switch", { name: "Memory for iglo.code" })).toBeDisabled();
    expect(state.install).not.toHaveBeenCalled();
  });

  it("sends another environment's key only over its own connection, and only where it can", async () => {
    await setup();
    await using _screen = await render(panel);

    await expect
      .element(page.getByText("This environment runs an older iglo.code without Memory."))
      .toBeVisible();
    await expect
      .element(page.getByText("This browser is not connected to this environment."))
      .toBeVisible();

    const setKeyButtons = page.getByRole("button", { name: "Set key" }).elements();
    expect(setKeyButtons.map((button) => button.closest("[inert]") === null)).toEqual([
      true,
      false,
      false,
    ]);
    await userEvent.click(setKeyButtons[0]!);
    await userEvent.fill(
      page.getByRole("textbox", { name: "OpenRouter API key" }).last(),
      "sk-or-1",
    );
    await userEvent.click(page.getByRole("button", { name: "Save key" }));
    expect(state.updateSettings).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("env-vps"),
      input: { patch: { memory: { keySource: "own", openrouterApiKey: "sk-or-1" } } },
    });
  });

  it("waits for the environment's config, then shows one without Memory as unsupported", async () => {
    await setup({ supported: false });
    await act(() => appAtomRegistry.set(state.config as never, null as never));
    await using _screen = await render(panel);
    await expect.element(page.getByText("Checking…")).toBeVisible();
    await expect
      .element(page.getByText(/runs an older iglo\.code without Memory\. Update it/))
      .not.toBeInTheDocument();

    await act(() =>
      appAtomRegistry.set(
        state.config as never,
        { environment: { capabilities: { memory: false } }, settings: state.settings } as never,
      ),
    );

    await expect
      .element(
        page.getByText(
          "This environment runs an older iglo.code without Memory. Update it to use Memory here.",
        ),
      )
      .toBeVisible();
    await expect.element(page.getByRole("switch", { name: "Use memory" })).not.toBeInTheDocument();
  });

  it("shows install progress and an unsupported host", async () => {
    await setup({
      status: status({
        state: "installing",
        phase: "downloading",
        version: null,
        downloadedBytes: 4_200_000,
        totalBytes: 12_600_000,
      }),
    });
    await using screen = await render(panel);
    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();

    state.status = status({
      state: "unsupported",
      version: null,
      platform: { target: null, unsupportedReason: "No build for linux-arm64." },
    });
    state.status = {
      ...state.status,
      binary: { source: "none", path: null, version: null, compatible: false },
    };
    await screen.rerender(
      <RegistryContext.Provider value={appAtomRegistry}>
        <MemorySettingsPanel key="unsupported-host" />
      </RegistryContext.Provider>,
    );
    await expect.element(page.getByText("No build for linux-arm64.")).toBeVisible();
  });
});
