import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { __setPrimaryHttpRunnerForTests } from "../../lib/runtime";
import {
  __resetServerAuthBootstrapForTests,
  resolveInitialServerAuthGateState,
  resolvePrimaryEnvironmentHttpUrl,
} from ".";
import { __resetRememberedPrimaryForTests } from "./remembered";

const REMEMBERED_KEY = "iglo-code:primary-environment:v1";

function installRememberedPrimary(url: string) {
  const reload = vi.fn().mockName("location.reload");
  const stored = new Map([
    [REMEMBERED_KEY, JSON.stringify({ environmentId: "env-a", label: "Workhorse" })],
  ]);
  vi.stubGlobal("window", {
    location: Object.assign(new URL(url), { reload }),
    history: { replaceState: vi.fn().mockName("history.replaceState") },
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      removeItem: (key: string) => stored.delete(key),
    },
  });
  vi.stubGlobal("document", { title: "" });
  return { reload, stored };
}

function installTestBrowser(url: string) {
  vi.stubGlobal("window", {
    location: new URL(url),
    history: {
      replaceState: vi.fn(),
    },
  });
}

describe("environmentBootstrap", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    installTestBrowser("http://localhost/");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("uses https descriptor urls when the primary environment uses wss", () => {
    vi.stubEnv("VITE_HTTP_URL", "https://remote.example.com");
    vi.stubEnv("VITE_WS_URL", "wss://remote.example.com");

    expect(resolvePrimaryEnvironmentHttpUrl("/.well-known/t3/environment")).toBe(
      "https://remote.example.com/.well-known/t3/environment",
    );
  });

  describe("a remembered server", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      __resetServerAuthBootstrapForTests();
      __resetRememberedPrimaryForTests();
    });

    afterEach(() => __setPrimaryHttpRunnerForTests());

    it("opens before the session answers, and starts over when the session is rejected", async () => {
      const { reload, stored } = installRememberedPrimary("http://localhost/env-a/thread");
      let answer = (_session: unknown) => {};
      __setPrimaryHttpRunnerForTests(
        vi
          .fn()
          .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
          // The Tailscale sign-in that follows is refused.
          .mockRejectedValue(new Error("refused")) as never,
      );

      await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
        status: "authenticated",
      });
      expect(reload).not.toHaveBeenCalled();

      answer({ authenticated: false, auth: {} });
      await vi.advanceTimersByTimeAsync(0);
      expect(stored.has(REMEMBERED_KEY)).toBe(false);
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it("keeps the saved copy while the server cannot be reached, then still checks it", async () => {
      const { reload, stored } = installRememberedPrimary("http://localhost/env-a/thread");
      const run = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
      __setPrimaryHttpRunnerForTests(run as never);

      await resolveInitialServerAuthGateState();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(stored.has(REMEMBERED_KEY)).toBe(true);
      expect(reload).not.toHaveBeenCalled();

      run.mockResolvedValueOnce({ authenticated: false, auth: {} });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it.each([
      "http://localhost/pair",
      "http://localhost/connect-agent?request=1",
      "http://localhost/#token=ABC",
    ])("waits for the server at %s", async (url) => {
      installRememberedPrimary(url);
      __setPrimaryHttpRunnerForTests((() => new Promise(() => {})) as never);
      const settled = vi.fn();
      void resolveInitialServerAuthGateState().then(settled);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(settled).not.toHaveBeenCalled();
    });
  });
});
