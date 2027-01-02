import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { FORK_CLIENT_DEFAULTS_VERSION } from "@t3tools/contracts/forkSettingsDefaults";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

function getTestWindow(): Window & typeof globalThis {
  const localStorage = createLocalStorageStub();
  const testWindow = {
    localStorage,
  } as Window & typeof globalThis;
  vi.stubGlobal("window", testWindow);
  vi.stubGlobal("localStorage", localStorage);
  return testWindow;
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("clientPersistenceStorage", () => {
  it.each(['{"wordWrap":'])(
    "does not treat malformed saved settings as absent: %s",
    async (value) => {
      const testWindow = getTestWindow();
      testWindow.localStorage.setItem("t3code:client-settings:v1", value);
      const { readBrowserClientSettings } = await import("./clientPersistenceStorage");

      expect(() => readBrowserClientSettings()).toThrow(
        expect.objectContaining({
          _tag: "LocalStorageOperationError",
          operation: "decode",
          storageKey: "t3code:client-settings:v1",
        }),
      );
      expect(testWindow.localStorage.getItem("t3code:client-settings:v1")).toBe(value);
    },
  );

  it("applies fork client defaults to saved settings once", async () => {
    const testWindow = getTestWindow();
    const saved = {
      ...DEFAULT_CLIENT_SETTINGS,
      followUpBehavior: "steer" as const,
      resizeImageAttachments: true,
    };
    testWindow.localStorage.setItem("t3code:client-settings:v1", JSON.stringify(saved));
    const { readBrowserClientSettings } = await import("./clientPersistenceStorage");

    expect(readBrowserClientSettings()).toMatchObject({
      followUpBehavior: "queue",
      resizeImageAttachments: false,
    });
    expect(
      JSON.parse(testWindow.localStorage.getItem("t3code:client-settings:v1")!).followUpBehavior,
    ).toBe("queue");
    expect(testWindow.localStorage.getItem("iglo-code:fork-client-defaults-version")).toBe(
      String(FORK_CLIENT_DEFAULTS_VERSION),
    );

    const chosen = { ...saved, followUpBehavior: "steer" as const };
    testWindow.localStorage.setItem("t3code:client-settings:v1", JSON.stringify(chosen));
    expect(readBrowserClientSettings()).toEqual(chosen);
  });

  it.each([
    ["a destination", { id: "a", destination: { kind: "device" } }, "a"],
    ["Off", "off", "off"],
    [
      "a cloud provider whose key was saved",
      { pending: { id: "b", destination: { kind: "device" } }, previous: "off" },
      "b",
    ],
    [
      "a cloud provider whose key was never saved",
      { pending: { id: "c", destination: { kind: "device" } }, previous: "off" },
      "off",
    ],
  ])("reads the voice choice this browser kept to itself: %s", async (_, legacy, expected) => {
    const { localStorage } = getTestWindow();
    localStorage.setItem("t3code:voice-audio-grant:v1", JSON.stringify(legacy));
    localStorage.setItem("t3code:voice-audio-grant:v1:saved:b", "true");
    localStorage.setItem("t3code:voice-raw-audio:v1", "true");
    const { clearMigratedClientSettings, readBrowserClientSettings } =
      await import("./clientPersistenceStorage");

    const settings = readBrowserClientSettings();
    const choice = settings?.voiceAudioChoice;
    expect(choice === "off" ? choice : choice?.id).toBe(expected);
    expect(settings).toMatchObject({ voiceRawAudio: true, voiceCleanupGrant: null });
    clearMigratedClientSettings();
    expect(readBrowserClientSettings()).toBeNull();
  });

  it("starts a browser without saved settings from the fork defaults", async () => {
    const testWindow = getTestWindow();
    const { readBrowserClientSettings } = await import("./clientPersistenceStorage");

    expect(readBrowserClientSettings()).toBeNull();
    expect(DEFAULT_CLIENT_SETTINGS.followUpBehavior).toBe("queue");
    expect(DEFAULT_CLIENT_SETTINGS.resizeImageAttachments).toBe(false);
    expect(testWindow.localStorage.getItem("t3code:client-settings:v1")).toBeNull();
    expect(testWindow.localStorage.getItem("iglo-code:fork-client-defaults-version")).toBe(
      String(FORK_CLIENT_DEFAULTS_VERSION),
    );
  });
});
