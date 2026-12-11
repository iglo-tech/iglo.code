// oxlint-disable effecttsgo/global-timers, effecttsgo/node-builtin-import -- Hands a real file on disk to a real desktop browser; a fake timer holds a profile removal open.
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts";
import { chromium, type Browser, type BrowserContext, type BrowserType } from "playwright-core";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ServerBrowserContexts } from "./ServerBrowserContexts.ts";

const launches = vi.hoisted(() => ({
  launch: vi.fn<BrowserType["launch"]>(),
  persistent: vi.fn<BrowserType["launchPersistentContext"]>(),
  mkdir: vi.fn().mockResolvedValue(undefined),
  rm: vi.fn().mockResolvedValue(undefined),
}));
const launchChromium = chromium.launch.bind(chromium);
const launchPersistentChromium = chromium.launchPersistentContext.bind(chromium);
vi.spyOn(chromium, "launch").mockImplementation(launches.launch);
vi.spyOn(chromium, "launchPersistentContext").mockImplementation(launches.persistent);
vi.mock("node:fs/promises", () => ({ mkdir: launches.mkdir, rm: launches.rm }));

const makePage = (initialUrl = "about:blank") => {
  let currentUrl = initialUrl;
  return {
    url: vi.fn(() => currentUrl),
    goto: vi.fn(async (nextUrl: string) => {
      currentUrl = nextUrl;
    }),
    close: vi.fn(async () => {}),
    once: vi.fn(),
  };
};

const makeContext = (pages: ReadonlyArray<ReturnType<typeof makePage>> = []) => {
  const events = new NodeEvents.EventEmitter();
  let closed = false;
  return {
    on: vi.fn((event: string, listener: () => void) => events.on(event, listener)),
    pages: vi.fn(() => pages),
    addInitScript: vi.fn(async () => {}),
    newPage: vi.fn(async () => ({ once: vi.fn() })),
    isClosed: () => closed,
    close: vi.fn(async () => {
      if (!closed) {
        closed = true;
        events.emit("close");
      }
    }),
  };
};

const makeBrowser = () => {
  const events = new NodeEvents.EventEmitter();
  const contexts: ReturnType<typeof makeContext>[] = [];
  return {
    created: contexts,
    contexts: () => contexts.filter((context) => !context.isClosed()),
    on: vi.fn((event: string, listener: () => void) => events.on(event, listener)),
    newContext: vi.fn(async () => {
      const context = makeContext();
      contexts.push(context);
      return context as unknown as BrowserContext;
    }),
    close: vi.fn(async () => {
      for (const context of contexts) await context.close();
      events.emit("disconnected");
    }),
  };
};

// Server code has no DOM types, so the in-page probe is source text. The abort only
// bounds a hang: an unpatched headed Chrome leaves these requests pending indefinitely.
const WEBAUTHN_PROBE = `(async () => {
  const challenge = new Uint8Array(32);
  const settle = (request) => request.then(() => "resolved", (error) => error.name);
  const get = await settle(navigator.credentials.get({
    publicKey: { challenge, rpId: location.hostname, userVerification: "preferred" },
    signal: AbortSignal.timeout(2000),
  }));
  const create = await settle(navigator.credentials.create({
    publicKey: {
      challenge,
      rp: { name: "test" },
      user: { id: new Uint8Array(16), name: "test", displayName: "test" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    },
    signal: AbortSignal.timeout(2000),
  }));
  const capabilities = await PublicKeyCredential.getClientCapabilities();
  return {
    get,
    create,
    otherCredentialApis: [
      ...["IdentityCredential", "IdentityProvider", "DigitalCredential"].filter(
        (name) => name in globalThis,
      ),
      ...document.featurePolicy.features().filter((name) => name.startsWith("digital-credentials")),
    ],
    platform: await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(),
    conditional: await PublicKeyCredential.isConditionalMediationAvailable(),
    capabilities: [
      "conditionalCreate",
      "conditionalGet",
      "hybridTransport",
      "immediateGet",
      "passkeyPlatformAuthenticator",
      "userVerifyingPlatformAuthenticator",
    ].filter((name) => capabilities[name]),
  };
})()`;

const options = () => ({
  profilesDir: "/test/profiles",
  chromeVersion: "158.0.8127.36",
  executable: vi.fn(async () => "/test/chromium"),
  env: () => ({}),
});

const withLauncher = () => {
  const release = vi.fn(async () => {});
  return {
    release,
    configuration: {
      ...options(),
      launcher: vi.fn(async (executable: string) => ({ path: `${executable}-launcher`, release })),
    },
  };
};

beforeEach(() => {
  launches.launch.mockReset();
  launches.persistent.mockReset();
  launches.mkdir.mockClear();
  launches.rm.mockClear();
});

describe("ServerBrowserContexts", () => {
  it("closes the shared browser only after it holds no context for the idle period", async () => {
    vi.useFakeTimers();
    try {
      const first = makeBrowser();
      const second = makeBrowser();
      launches.launch
        .mockResolvedValueOnce(first as unknown as Browser)
        .mockResolvedValueOnce(second as unknown as Browser);
      const pool = new ServerBrowserContexts({ ...options(), idleBrowserMs: 10 });
      const agent = await pool.contextFor("default", "agent");
      await pool.scratchPage();
      await agent.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).not.toHaveBeenCalled();
      await first.created[1]!.close();
      await vi.advanceTimersByTimeAsync(9);
      const next = await pool.contextFor("default", "next");
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).not.toHaveBeenCalled();
      await next.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).toHaveBeenCalledOnce();
      await pool.contextFor("default", "later");
      expect(launches.launch).toHaveBeenCalledTimes(2);
      expect(second.newContext).toHaveBeenCalledOnce();
      await pool.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lazily shares one browser across concurrent isolated sessions and reuses each context", async () => {
    const browser = makeBrowser();
    const launch = Promise.withResolvers<Browser>();
    const started = Promise.withResolvers<void>();
    launches.launch.mockImplementation(() => {
      started.resolve();
      return launch.promise;
    });
    const { configuration, release } = withLauncher();
    const pool = new ServerBrowserContexts(configuration);
    expect(configuration.executable).not.toHaveBeenCalled();
    const first = pool.contextFor("default", "agent-a");
    const again = pool.contextFor("default", "agent-a");
    const second = pool.contextFor("default", "agent-b");
    const incognito = pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
    await started.promise;
    // Playwright may retry the same path until the launch settles.
    expect(release).not.toHaveBeenCalled();
    launch.resolve(browser as unknown as Browser);
    const [a, reused, b, privateContext] = await Promise.all([first, again, second, incognito]);
    expect(release).toHaveBeenCalledTimes(1);
    expect(a).toBe(reused);
    expect(new Set([a, b, privateContext]).size).toBe(3);
    expect(launches.launch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ executablePath: "/test/chromium-launcher" }),
    );
    expect(launches.persistent).not.toHaveBeenCalled();
    expect(browser.newContext).toHaveBeenCalledWith({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
    });
    await pool.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
    for (const context of browser.created) expect(context.close).toHaveBeenCalled();
  });

  it("keeps human profiles persistent without sharing their storage with agents", async () => {
    const human = makeContext();
    const browser = makeBrowser();
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const { configuration, release } = withLauncher();
    const pool = new ServerBrowserContexts(configuration);
    const persistent = await pool.contextFor("work/team");
    expect(await pool.contextFor("work/team")).toBe(persistent);
    expect(await pool.contextFor("work/team", "agent")).not.toBe(persistent);
    expect(launches.persistent).toHaveBeenCalledExactlyOnceWith(
      "/test/profiles/work%2Fteam",
      expect.objectContaining({ chromiumSandbox: true, executablePath: "/test/chromium-launcher" }),
    );
    expect(release).toHaveBeenCalledTimes(2);
    expect(launches.mkdir).toHaveBeenCalledWith("/test/profiles/work%2Fteam", { recursive: true });
    await pool.close();
    expect(human.close).toHaveBeenCalledTimes(1);
  });

  it("keeps one blank anchor page in a persistent context so headed Chrome stays alive", async () => {
    const blank = makePage("about:blank");
    const restored = makePage("https://example.test/");
    const extra = makePage("https://extra.test/");
    const firstContext = makeContext([blank]);
    const secondContext = makeContext([restored, extra]);
    launches.persistent
      .mockResolvedValueOnce(firstContext as unknown as BrowserContext)
      .mockResolvedValueOnce(secondContext as unknown as BrowserContext);
    const pool = new ServerBrowserContexts(options());

    await pool.contextFor("default");
    expect(blank.close).not.toHaveBeenCalled();
    expect(blank.goto).not.toHaveBeenCalled();

    await pool.contextFor("restored");
    expect(restored.close).not.toHaveBeenCalled();
    expect(restored.goto).toHaveBeenCalledExactlyOnceWith("about:blank", {
      waitUntil: "commit",
      timeout: 5_000,
    });
    expect(extra.close).toHaveBeenCalledTimes(1);

    await pool.close();
  });

  it("clears a profile by closing its open context before deleting its storage", async () => {
    const human = makeContext();
    const browser = makeBrowser();
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const onContextClose = vi.fn();
    const pool = new ServerBrowserContexts({ ...options(), onContextClose });
    const persistent = await pool.contextFor("work/team");
    const agent = await pool.contextFor("work/team", "agent");
    launches.rm.mockImplementationOnce(async () => {
      expect(human.close).toHaveBeenCalledTimes(1);
    });
    await pool.clearProfile("work/team");
    expect(onContextClose).toHaveBeenCalledExactlyOnceWith(persistent);
    expect(launches.rm).toHaveBeenCalledExactlyOnceWith("/test/profiles/work%2Fteam", {
      recursive: true,
      force: true,
    });
    expect(await pool.contextFor("work/team", "agent")).toBe(agent);
    expect(browser.created[0]?.close).not.toHaveBeenCalled();
    launches.persistent.mockResolvedValue(makeContext() as unknown as BrowserContext);
    expect(await pool.contextFor("work/team")).not.toBe(persistent);
    await pool.clearProfile("never-opened");
    expect(launches.rm).toHaveBeenLastCalledWith("/test/profiles/never-opened", {
      recursive: true,
      force: true,
    });
    await pool.close();
  });

  it("close waits for an in-flight profile clear to finish", async () => {
    vi.useFakeTimers();
    try {
      launches.persistent.mockResolvedValue(makeContext() as unknown as BrowserContext);
      const pool = new ServerBrowserContexts(options());
      await pool.contextFor("work-team");
      const order: string[] = [];
      launches.rm.mockImplementationOnce(async () => {
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- fake timer, advanced below; lets close() settle first if it does not wait for the clear
        await new Promise((resolve) => setTimeout(resolve, 10));
        order.push("removed");
      });
      const clearing = pool.clearProfile("work-team");
      const closing = pool.close().then(() => order.push("closed"));
      await vi.advanceTimersByTimeAsync(10);
      await Promise.all([clearing, closing]);
      expect(order).toEqual(["removed", "closed"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never launches a profile queued behind a clear once the pool is closing", async () => {
    launches.persistent.mockResolvedValue(makeContext() as unknown as BrowserContext);
    const configuration = options();
    const pool = new ServerBrowserContexts(configuration);
    await pool.contextFor("work-team");
    const clearing = pool.clearProfile("work-team");
    const reopening = pool.contextFor("work-team");
    const closing = pool.close();
    await expect(reopening).rejects.toThrow("The preview browser is closed.");
    await Promise.all([clearing, closing]);
    expect(configuration.executable).toHaveBeenCalledOnce();
    expect(launches.mkdir).toHaveBeenCalledOnce();
    expect(launches.persistent).toHaveBeenCalledOnce();
  });

  it.each([undefined, "default"])(
    "never retries a failed %s launch with the sandbox disabled",
    async (profile) => {
      const launch = profile ? launches.persistent : launches.launch;
      launch.mockRejectedValue(new Error("sandbox unavailable"));
      const pool = new ServerBrowserContexts(options());
      await expect(pool.contextFor(profile ?? INCOGNITO_BROWSER_PROFILE_ID)).rejects.toThrow(
        "sandbox unavailable",
      );
      expect(launch).toHaveBeenCalledTimes(1);
      expect(
        profile ? launches.persistent.mock.calls[0]?.[1] : launches.launch.mock.calls[0]?.[0],
      ).toMatchObject({ chromiumSandbox: true });
      await pool.close();
    },
  );

  it("launches the browser headed on Linux with the display the environment resolver supplies", async () => {
    const browser = makeBrowser();
    const human = makeContext();
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    const pool = new ServerBrowserContexts({
      ...options(),
      platform: "linux",
      env: () => ({ DISPLAY: ":42" }),
    });
    await pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
    await pool.contextFor("work/team");
    expect(launches.launch.mock.calls[0]?.[0]).toMatchObject({
      headless: false,
      env: { DISPLAY: ":42" },
    });
    expect(launches.persistent.mock.calls[0]?.[1]).toMatchObject({
      headless: false,
      env: { DISPLAY: ":42" },
    });
    await pool.close();
  });

  it("adds Linux display flags on Linux and runs headless as plain Chrome elsewhere", async () => {
    const browser = makeBrowser();
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const pool = new ServerBrowserContexts({ ...options(), platform: "linux" });
    await pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
    expect(launches.launch.mock.calls[0]?.[0]).toMatchObject({
      args: expect.arrayContaining(["--password-store=basic", "--ozone-platform-hint=auto"]),
    });
    expect(launches.launch.mock.calls[0]?.[0]?.args?.join(" ")).not.toContain("--user-agent");
    await pool.close();

    launches.launch.mockClear();
    launches.launch.mockResolvedValue(makeBrowser() as unknown as Browser);
    launches.persistent.mockResolvedValue(makeContext() as unknown as BrowserContext);
    const other = new ServerBrowserContexts({ ...options(), platform: "darwin" });
    await other.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
    await other.contextFor("default");
    const userAgent =
      "--user-agent=Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
    for (const launched of [
      launches.launch.mock.calls[0]?.[0],
      launches.persistent.mock.calls.at(-1)?.[1],
    ]) {
      expect(launched).toMatchObject({ headless: true });
      expect(launched?.args).toContain(userAgent);
      expect(launched?.args).not.toContain("--password-store=basic");
    }
    await other.close();
  });

  it("propagates a display failure instead of launching", async () => {
    const failure = new Error("no display");
    const configuration = options();
    const pool = new ServerBrowserContexts({
      ...configuration,
      env: () => {
        throw failure;
      },
    });
    await expect(pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID)).rejects.toBe(failure);
    // The display fails before the browser download starts.
    expect(configuration.executable).not.toHaveBeenCalled();
    expect(launches.launch).not.toHaveBeenCalled();
    await pool.close();
  });

  it("retries a failed startup on a later request with sandboxing still enabled", async () => {
    const browser = makeBrowser();
    launches.launch
      .mockRejectedValueOnce(new Error("executable unavailable"))
      .mockResolvedValue(browser as unknown as Browser);
    const pool = new ServerBrowserContexts(options());
    await expect(pool.contextFor("default", "agent")).rejects.toThrow("executable unavailable");
    await pool.contextFor("default", "agent");
    expect(launches.launch).toHaveBeenCalledTimes(2);
    expect(launches.launch).toHaveBeenLastCalledWith(
      expect.objectContaining({ chromiumSandbox: true }),
    );
    await pool.close();
  });

  it.each([
    ["a saved profile", "default"],
    ["an incognito tab", INCOGNITO_BROWSER_PROFILE_ID],
  ])("rejects WebAuthn requests at once in every frame of %s", async (_label, profileId) => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-webauthn-"));
    launches.launch.mockImplementation((launchOptions) =>
      launchChromium({
        args: [...(launchOptions?.args ?? []), "--site-per-process"],
        headless: true,
      }),
    );
    launches.persistent.mockImplementation((userDataDir, launchOptions) =>
      launchPersistentChromium(userDataDir, {
        args: [...(launchOptions?.args ?? []), "--site-per-process"],
        viewport: launchOptions?.viewport ?? null,
        headless: true,
      }),
    );
    const pool = new ServerBrowserContexts({ ...options(), profilesDir: directory });
    // The frame's other origin puts it in its own process, as on real sign-in pages.
    const server = NodeHttp.createServer((request, response) => {
      const { port } = server.address() as NodeNet.AddressInfo;
      response.setHeader("content-type", "text/html");
      response.end(
        request.url === "/frame"
          ? "<p>frame</p>"
          : `<iframe src="http://127.0.0.1:${port}/frame" allow="publickey-credentials-get *; publickey-credentials-create *"></iframe>`,
      );
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, resolve));
      const { port } = server.address() as NodeNet.AddressInfo;
      const context = await pool.contextFor(profileId);
      const page = await context.newPage();
      await page.goto(`http://localhost:${port}/`);
      const frame = page.frames().find((candidate) => candidate.url().endsWith("/frame"));
      expect(frame).toBeDefined();
      // Only an out-of-process frame has its own CDP target.
      await (await context.newCDPSession(frame!)).detach();
      for (const target of [page.mainFrame(), frame!]) {
        expect(await target.evaluate(WEBAUTHN_PROBE)).toEqual({
          get: "NotAllowedError",
          create: "NotAllowedError",
          otherCredentialApis: [],
          platform: false,
          conditional: false,
          capabilities: [],
        });
      }
    } finally {
      await pool.close();
      await new Promise((resolve) => server.close(resolve));
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });
});
