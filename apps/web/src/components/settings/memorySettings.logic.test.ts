import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import {
  DEFAULT_SERVER_SETTINGS,
  requiredScopesForServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  enableProjectMemory,
  memorySettingsPatch,
  projectMemoryOverrideMissingScopes,
  projectMemoryOverridePatch,
} from "./memorySettings.logic";

describe("memorySettingsPatch", () => {
  it("sends only the keys that changed, so a key change never needs providers:manage", () => {
    const current = { ...DEFAULT_SERVER_SETTINGS.memory, binaryPath: "/opt/iglo.memory" };
    const patch = memorySettingsPatch(current, {
      enabled: false,
      binaryPath: "/opt/iglo.memory",
      managedInstall: true,
    });
    expect(patch).toEqual({ memory: { enabled: false } });
    expect(requiredScopesForServerSettingsPatch(patch!)).toEqual([AuthSettingsWriteScope]);

    expect(
      requiredScopesForServerSettingsPatch(memorySettingsPatch(current, { binaryPath: "" })!),
    ).toContain(AuthProvidersManageScope);
    expect(memorySettingsPatch(current, { enabled: true, keySource: "own" })).toBeNull();
  });
});

describe("projectMemoryOverrideMissingScopes", () => {
  it("asks for what the rest of the stored entry needs, not only settings:write", () => {
    const projectId = ProjectId.make("project-web");
    const settings = {
      projectSettingsOverrides: {
        [projectId]: {
          defaultProjectScripts: [
            {
              id: "test",
              name: "Test",
              command: "bun test",
              icon: "test",
              runOnWorktreeCreate: false,
            },
          ],
        },
      },
    } as unknown as Parameters<typeof projectMemoryOverrideMissingScopes>[0];
    const settingsWriteOnly = (scope: string) => scope === AuthSettingsWriteScope;

    expect(
      projectMemoryOverrideMissingScopes(settings, projectId, false, settingsWriteOnly),
    ).toEqual([AuthOrchestrationOperateScope]);
    expect(
      projectMemoryOverrideMissingScopes(
        { projectSettingsOverrides: {} },
        projectId,
        false,
        settingsWriteOnly,
      ),
    ).toEqual([]);
  });
});

describe("enableProjectMemory", () => {
  const ok = { ok: true } as const;

  it("sets the repository up when it has no .agent/memory.json", async () => {
    const writeOverride = vi.fn(async () => ok);
    const initProject = vi.fn(async () => ({ ok: true, files: [".agent/memory.json"] }) as const);
    await expect(
      enableProjectMemory({
        disabledByOverride: false,
        initialized: false,
        writeOverride,
        initProject,
      }),
    ).resolves.toEqual({ ok: true, initializedFiles: [".agent/memory.json"] });
    expect(writeOverride).not.toHaveBeenCalled();
    expect(initProject).toHaveBeenCalledOnce();
  });

  it("only clears the override when the repository is already set up", async () => {
    const writeOverride = vi.fn(async () => ok);
    const initProject = vi.fn(async () => ({ ok: true, files: [] }) as const);
    await expect(
      enableProjectMemory({
        disabledByOverride: true,
        initialized: true,
        writeOverride,
        initProject,
      }),
    ).resolves.toEqual({ ok: true, initializedFiles: null });
    expect(writeOverride).toHaveBeenCalledOnce();
    expect(initProject).not.toHaveBeenCalled();
  });

  it("does not set the repository up when clearing the override failed", async () => {
    const initProject = vi.fn(async () => ({ ok: true, files: [] }) as const);
    await expect(
      enableProjectMemory({
        disabledByOverride: true,
        initialized: false,
        writeOverride: async () => ({ ok: false, message: "denied" }),
        initProject,
      }),
    ).resolves.toEqual({ ok: false, step: "settings", message: "denied" });
    expect(initProject).not.toHaveBeenCalled();
  });
});

it("keeps the project's other overrides when it writes memoryEnabled", () => {
  const projectId = ProjectId.make("p");
  expect(
    projectMemoryOverridePatch(
      { projectSettingsOverrides: { [projectId]: { newWorktreesStartFromOrigin: true } } },
      projectId,
      false,
    ),
  ).toEqual({
    projectSettingsOverrides: {
      [projectId]: { newWorktreesStartFromOrigin: true, memoryEnabled: false },
    },
  });
});
