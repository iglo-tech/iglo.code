import * as runtime from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettings,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";

const persistenceMocks = vi.hoisted(() => ({
  getClientSettings: vi.fn<() => Promise<ClientSettings | null>>(),
  setClientSettings: vi.fn<(settings: ClientSettings) => Promise<void>>(),
}));

vi.mock("~/localApi", () => ({
  ensureLocalApi: () => ({ persistence: persistenceMocks }),
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), { spy: true });

vi.mock(import("../clientPersistenceStorage"), { spy: true });

vi.mock(import("../state/primaryEnvironment"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { EnvironmentId } = await import("@t3tools/contracts/baseSchemas");
  return {
    ...(await original()),
    primaryEnvironmentIdAtom: Atom.make(EnvironmentId.make("primary")),
  };
});

import * as clientPersistence from "../clientPersistenceStorage";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { environmentSession } from "../state/session";
import {
  startClientPreferencesSync,
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  ensureClientSettingsHydrated,
  getClientSettings,
  mergeEnvironmentSettings,
  persistClientSettingsPatch,
  persistClientSettingsUpdate,
  prepareModelPreferencesPatch,
  subscribeClientSettings,
} from "./useSettings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { setSectionExpanded } from "../sharedViewState";

beforeEach(() => {
  vi.mocked(clientPersistence.clearMigratedClientSettings)
    .mockReset()
    .mockImplementation(() => {});
  persistenceMocks.getClientSettings.mockReset().mockResolvedValue(null);
  persistenceMocks.setClientSettings.mockReset().mockResolvedValue(undefined);
  __resetClientSettingsPersistenceForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

it("follows primary server pushes without echoing preferences back into browser storage", async () => {
  const settings = Atom.make<ServerSettings>({
    ...DEFAULT_SERVER_SETTINGS,
    clientPreferences: { language: "pl", wordWrap: false },
  });
  vi.spyOn(serverEnvironment, "settingsValueAtom").mockReturnValue(settings);
  vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(
    Atom.make(AsyncResult.initial()),
  );
  persistenceMocks.getClientSettings.mockResolvedValue({
    ...DEFAULT_CLIENT_SETTINGS,
    language: "fr",
  });
  const stop = startClientPreferencesSync();
  try {
    const drain = () =>
      persistClientSettingsUpdate(
        (current) => current,
        async () => {},
      );
    await drain();
    expect(getClientSettings().language).toBe("pl");
    expect(getClientSettings().wordWrap).toBe(false);
    // Combined into one save while it waits; the server must get both.
    void persistClientSettingsPatch({ advancedTypography: true });
    await persistClientSettingsPatch({ glassOpacity: 90 });
    appAtomRegistry.set(settings, {
      ...DEFAULT_SERVER_SETTINGS,
      clientPreferences: { language: "de" },
    });
    await drain();
    expect(getClientSettings().language).toBe("de");
    expect(getClientSettings().advancedTypography).toBe(true);
    expect(getClientSettings().glassOpacity).toBe(90);
    expect(getClientSettings().wordWrap).toBe(true);
    expect(persistenceMocks.setClientSettings).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

describe("shared voice choice", () => {
  const picked = {
    id: "grant",
    destination: { kind: "environment" as const, environmentId: EnvironmentId.make("workhorse") },
  };
  const drain = () =>
    persistClientSettingsUpdate(
      (current) => current,
      async () => {},
    );

  function openClient(shared: NonNullable<ServerSettings["clientPreferences"]>) {
    const server = Atom.make<ServerSettings>({
      ...DEFAULT_SERVER_SETTINGS,
      clientPreferences: shared,
    });
    vi.spyOn(serverEnvironment, "settingsValueAtom").mockReturnValue(server);
    vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(
      Atom.make(
        AsyncResult.success({ authenticated: true, scopes: [AuthSettingsWriteScope] } as never),
      ),
    );
    const send = vi
      .spyOn(runtime, "runAtomCommand")
      .mockImplementation(async (_registry, _command, request) => {
        const { patch } = (request as { input: { patch: ServerSettingsPatch } }).input;
        const next = applyServerSettingsPatch(appAtomRegistry.get(server), patch);
        appAtomRegistry.set(server, next);
        return AsyncResult.success(next) as never;
      });
    // The sync source reads its atoms through the spies above only when it is computed again.
    appAtomRegistry.reset();
    return { server, send, [Symbol.dispose]: startClientPreferencesSync() };
  }

  it("applies a choice and Off from another client without writing anything back", async () => {
    using client = openClient({ voiceAudioChoice: picked });
    await drain();
    expect(getClientSettings().voiceAudioChoice).toEqual(picked);
    appAtomRegistry.set(client.server, {
      ...DEFAULT_SERVER_SETTINGS,
      clientPreferences: { voiceAudioChoice: "off" },
    });
    await drain();
    expect(getClientSettings().voiceAudioChoice).toBe("off");
    expect(client.send).not.toHaveBeenCalled();
  });

  it.each([
    ["adopts it when none is shared", {}, picked],
    ["keeps the shared one", { voiceAudioChoice: "off" as const }, "off"],
  ])("a browser with its own older choice %s", async (_, shared, expected) => {
    persistenceMocks.getClientSettings.mockResolvedValue({
      ...DEFAULT_CLIENT_SETTINGS,
      voiceAudioChoice: picked,
    });
    using client = openClient(shared);
    await drain();
    if (expected === picked)
      expect(client.send.mock.calls[0]?.[2]).toMatchObject({
        input: { patch: { importClientPreferences: { voiceAudioChoice: picked } } },
      });
    else expect(client.send).not.toHaveBeenCalled();
    expect(getClientSettings().voiceAudioChoice).toEqual(expected);
    expect(clientPersistence.clearMigratedClientSettings).toHaveBeenCalledOnce();
  });

  it("a clean browser writes nothing", async () => {
    using client = openClient({});
    await drain();
    expect(client.send).not.toHaveBeenCalled();
  });

  it("folding a section works while nothing can be saved, without touching settings", async () => {
    using client = openClient({ wordWrap: false });
    await drain();
    client.send.mockRejectedValue(new Error("Fleet is offline"));
    await persistClientSettingsPatch({ expandedSections: { settled: true } });
    await persistClientSettingsPatch({ wordWrap: true });
    expect(getClientSettings().expandedSections).toEqual({ settled: true });
    expect(getClientSettings().wordWrap).toBe(false);
  });

  it("folding a section sends only that section and keeps what changed elsewhere", async () => {
    using client = openClient({ expandedSections: { settled: true, "project:p": false } });
    await drain();
    setSectionExpanded("sidebar", false);
    appAtomRegistry.set(client.server, {
      ...DEFAULT_SERVER_SETTINGS,
      clientPreferences: { expandedSections: { settled: true, "project:p": true } },
    });
    await drain();
    // The reply to the save is applied after it.
    await drain();
    expect(client.send.mock.calls[0]?.[2]).toHaveProperty("input.patch", {
      clientPreferences: { expandedSections: { sidebar: false } },
    });
    expect(getClientSettings().expandedSections).toEqual({
      settled: true,
      "project:p": true,
      sidebar: false,
    });
  });

  it("keeps a browser's own choice while an older server cannot store it", async () => {
    persistenceMocks.getClientSettings.mockResolvedValue({
      ...DEFAULT_CLIENT_SETTINGS,
      voiceAudioChoice: picked,
    });
    using client = openClient({});
    client.send.mockResolvedValue(
      AsyncResult.success({ ...DEFAULT_SERVER_SETTINGS, clientPreferences: {} }) as never,
    );
    await drain();
    expect(client.send).toHaveBeenCalledOnce();
    expect(clientPersistence.clearMigratedClientSettings).not.toHaveBeenCalled();
  });
});

describe("client settings hydration", () => {
  const savedSettings = {
    ...DEFAULT_CLIENT_SETTINGS,
    timestampFormat: "12-hour" as const,
    favorites: [{ provider: ProviderInstanceId.make("codex_work"), model: "gpt-5.6" }],
  };
  const onboardingCompletedAt = "2026-09-05T12:00:00.000Z";
  const complete = (current: ClientSettings) => ({ ...current, onboardingCompletedAt });

  it("waits for saved model preferences before applying the first server edit", async () => {
    const provider = ProviderInstanceId.make("codex_work");
    let finishRead!: (settings: ClientSettings) => void;
    persistenceMocks.getClientSettings.mockReturnValueOnce(
      new Promise((resolve) => {
        finishRead = resolve;
      }),
    );
    const patch = prepareModelPreferencesPatch(DEFAULT_SERVER_SETTINGS, {
      setModelFavorites: [{ provider, model: "new", favorite: true }],
      setModelsHidden: [{ provider, model: "new", hidden: true }],
    });
    expect(getClientSettings()).toBe(DEFAULT_CLIENT_SETTINGS);
    finishRead({
      ...savedSettings,
      providerModelPreferences: {
        [provider]: { hiddenModels: ["saved-hidden"], modelOrder: ["saved-order"] },
      },
    });
    const edited = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, await patch);
    expect(edited.favorites).toEqual([...savedSettings.favorites, { provider, model: "new" }]);
    expect(edited.providerModelPreferences?.[provider]).toEqual({
      hiddenModels: ["saved-hidden", "new"],
      modelOrder: ["saved-order"],
    });
  });

  it("rejects completion after a failed read and preserves saved preferences on retry", async () => {
    const failure = new Error("storage unavailable");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    persistenceMocks.getClientSettings
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(savedSettings);

    await expect(persistClientSettingsUpdate(complete)).rejects.toBe(failure);
    expect(persistenceMocks.setClientSettings).not.toHaveBeenCalled();
    expect(getClientSettings()).toBe(DEFAULT_CLIENT_SETTINGS);

    const completedSettings = { ...savedSettings, onboardingCompletedAt };
    await expect(persistClientSettingsUpdate(complete)).resolves.toEqual(completedSettings);
    expect(persistenceMocks.setClientSettings).toHaveBeenCalledExactlyOnceWith(completedSettings);
    expect(persistenceMocks.getClientSettings).toHaveBeenCalledTimes(2);
  });

  it("holds patches until a pending read supplies the saved preferences", async () => {
    let finishRead!: (settings: ClientSettings) => void;
    persistenceMocks.getClientSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
        }),
    );
    const persisted = new Promise<ClientSettings>((resolve) => {
      persistenceMocks.setClientSettings.mockImplementationOnce(async (settings) => {
        resolve(settings);
      });
    });

    const hydration = ensureClientSettingsHydrated();
    persistClientSettingsPatch({ wordWrap: false });
    expect(getClientSettings()).toBe(DEFAULT_CLIENT_SETTINGS);
    expect(persistenceMocks.setClientSettings).not.toHaveBeenCalled();

    finishRead(savedSettings);
    await hydration;
    await expect(persisted).resolves.toEqual({ ...savedSettings, wordWrap: false });
    expect(persistenceMocks.getClientSettings).toHaveBeenCalledOnce();
  });
});

describe("persistClientSettingsPatch", () => {
  it("does not replay older contrast values when a slow save catches up with a drag", async () => {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const started = Promise.withResolvers<void>();
    const firstSave = Promise.withResolvers<void>();
    persistenceMocks.setClientSettings.mockImplementationOnce(() => {
      started.resolve();
      return firstSave.promise;
    });

    const first = persistClientSettingsPatch({ appearanceContrast: 115 });
    await started.promise;
    const middle = persistClientSettingsPatch({ appearanceContrast: 95, glassOpacity: 90 });
    const last = persistClientSettingsPatch({ appearanceContrast: 180 });
    expect(getClientSettings().appearanceContrast).toBe(180);
    const onChange = vi.fn();
    const unsubscribe = subscribeClientSettings(onChange);
    firstSave.resolve();
    await Promise.all([first, middle, last]);
    unsubscribe();

    expect(onChange).not.toHaveBeenCalled();
    expect(persistenceMocks.setClientSettings).toHaveBeenCalledTimes(2);
    expect(persistenceMocks.setClientSettings).toHaveBeenLastCalledWith({
      ...DEFAULT_CLIENT_SETTINGS,
      appearanceContrast: 180,
      glassOpacity: 90,
    });
  });

  it("keeps the latest contrast visible across a queued settings update", async () => {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const first = persistClientSettingsPatch({ appearanceContrast: 95 });
    const update = persistClientSettingsUpdate((current) => ({ ...current, wordWrap: false }));
    const last = persistClientSettingsPatch({ appearanceContrast: 180 });
    const seen: number[] = [];
    const unsubscribe = subscribeClientSettings(() =>
      seen.push(getClientSettings().appearanceContrast),
    );
    await Promise.all([first, update, last]);
    unsubscribe();

    expect(seen).toEqual([180]);
    expect(getClientSettings().wordWrap).toBe(false);
  });

  it("waits for settings writes in request order", async () => {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    let finishFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    persistenceMocks.setClientSettings.mockImplementationOnce(() => {
      markFirstStarted();
      return new Promise<void>((resolve) => {
        finishFirst = resolve;
      });
    });

    const firstSettings = { ...DEFAULT_CLIENT_SETTINGS, snapShotFlash: false };
    const secondSettings = { ...firstSettings, snapShotPlaySound: false };
    const first = persistClientSettingsPatch({ snapShotFlash: false });
    await firstStarted;
    const second = persistClientSettingsPatch({ snapShotPlaySound: false });

    expect(persistenceMocks.setClientSettings).toHaveBeenCalledTimes(1);
    expect(getClientSettings()).toEqual(secondSettings);
    finishFirst();
    await Promise.all([first, second]);

    expect(persistenceMocks.setClientSettings).toHaveBeenNthCalledWith(1, firstSettings);
    expect(persistenceMocks.setClientSettings).toHaveBeenNthCalledWith(2, secondSettings);
  });

  // regression: #35010 a save in one tab reverted settings another tab saved after it loaded
  it("keeps a setting another tab saved after this tab loaded", async () => {
    vi.stubGlobal("window", new EventTarget());
    try {
      await ensureClientSettingsHydrated();
      const otherTabSettings = { ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "12-hour" as const };
      persistenceMocks.getClientSettings.mockResolvedValue(otherTabSettings);
      window.dispatchEvent(
        Object.assign(new Event("storage"), { key: "t3code:client-settings:v1" }),
      );

      await persistClientSettingsPatch({ wordWrap: false });

      expect(persistenceMocks.setClientSettings).toHaveBeenLastCalledWith({
        ...otherTabSettings,
        wordWrap: false,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("mergeEnvironmentSettings", () => {
  it("keeps server settlement settings when legacy client data contains retired keys", () => {
    const serverSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      sidebarAutoSettleAfterDays: 14,
      sidebarAutoSettleOnMerge: false,
    };
    const legacyClientSettings = {
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarAutoSettleAfterDays: 1,
      sidebarAutoSettleOnMerge: true,
    };

    const settings = mergeEnvironmentSettings(serverSettings, legacyClientSettings);

    expect(settings.sidebarAutoSettleAfterDays).toBe(14);
    expect(settings.sidebarAutoSettleOnMerge).toBe(false);
  });
});

describe("onboarding completion persistence", () => {
  it("keeps onboarding incomplete after a failed save and preserves preferences on retry", async () => {
    const failure = new Error("disk full");
    const persist = vi
      .fn<(settings: typeof DEFAULT_CLIENT_SETTINGS) => Promise<void>>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(undefined);
    const existingSettings = {
      ...DEFAULT_CLIENT_SETTINGS,
      timestampFormat: "12-hour" as const,
      favorites: [
        {
          provider: ProviderInstanceId.make("codex_work"),
          model: "gpt-5.6",
        },
      ],
    };
    __setClientSettingsForTests(existingSettings);
    const onboardingCompletedAt = "2026-09-01T12:00:00.000Z";
    const complete = (current: typeof DEFAULT_CLIENT_SETTINGS) => ({
      ...current,
      onboardingCompletedAt,
    });

    await expect(persistClientSettingsUpdate(complete, persist)).rejects.toBe(failure);
    expect(getClientSettings()).toBe(existingSettings);
    expect(getClientSettings().onboardingCompletedAt).toBeNull();

    const completedSettings = { ...existingSettings, onboardingCompletedAt };
    await expect(persistClientSettingsUpdate(complete, persist)).resolves.toEqual(
      completedSettings,
    );
    expect(getClientSettings()).toEqual(completedSettings);
    expect(persist).toHaveBeenLastCalledWith(completedSettings);
  });
});

it("uses the environment's model preferences after migration, including empty lists", () => {
  const client = {
    ...DEFAULT_CLIENT_SETTINGS,
    favorites: [{ provider: ProviderInstanceId.make("codex_work"), model: "old" }],
    providerModelPreferences: { codex_work: { hiddenModels: ["old"], modelOrder: [] } },
  };
  expect(mergeEnvironmentSettings(DEFAULT_SERVER_SETTINGS, client).favorites).toEqual(
    client.favorites,
  );
  const merged = mergeEnvironmentSettings(
    { ...DEFAULT_SERVER_SETTINGS, favorites: [], providerModelPreferences: {} },
    client,
  );
  expect(merged.favorites).toEqual([]);
  expect(merged.providerModelPreferences).toEqual({});
});
