// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Owns Playwright resources and their idle timer outside the Effect runtime.
import * as HostProcess from "@t3tools/shared/HostProcess";
import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts";
import { constVoid } from "effect/Function";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import type { Browser, BrowserContext, BrowserType } from "playwright-core";

import { sandboxDisabled } from "./PreviewBrowserHost.ts";

// Playwright loads its files from disk beside the compiled CLI.
const requirePlaywright = NodeModule.createRequire(
  HostProcess.resolveHostModuleUrl(import.meta.url),
);
const loadPlaywright = () =>
  requirePlaywright("playwright-core") as typeof import("playwright-core");

const UA_SYSTEMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "Macintosh; Intel Mac OS X 10_15_7",
  win32: "Windows NT 10.0; Win64; x64",
};

/** Headless Chrome names itself HeadlessChrome; sites that block it see plain Chrome instead. */
const headlessUserAgent = (version: string, platform: NodeJS.Platform) => {
  const major = /^\d+/.exec(version)?.[0];
  const system = UA_SYSTEMS[platform];
  return major && system
    ? `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
    : null;
};

const BADGE_STUB = `if (typeof WorkerNavigator === "function") for (const name of ["setAppBadge", "clearAppBadge"]) WorkerNavigator.prototype[name] = () => Promise.resolve();`;

// Chrome shows its passkey and security-key prompts as browser UI that the pane's
// screencast never captures, and that sheet blocks input to the tab until dismissed.
// Every WebAuthn request therefore rejects at once, as Chrome does when the user
// cancels, so sites fall back to their other sign-in methods.
const WEBAUTHN_UNAVAILABLE_SCRIPT = `(() => {
  if (typeof CredentialsContainer !== "function") return;
  const define = (target, name, value) =>
    Object.defineProperty(target, name, { configurable: true, writable: true, value });
  const proto = CredentialsContainer.prototype;
  for (const name of ["get", "create"]) {
    const original = proto[name];
    if (typeof original !== "function") continue;
    define(proto, name, { [name]() {
      try {
        const options = arguments[0];
        if (!options || !options.publicKey) return original.apply(this, arguments);
        if (options.signal && options.signal.aborted) return Promise.reject(options.signal.reason);
        return Promise.reject(new DOMException(
          "The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sctn-privacy-considerations-client.",
          "NotAllowedError",
        ));
      } catch (error) {
        return Promise.reject(error);
      }
    } }[name]);
  }
  if (typeof PublicKeyCredential !== "function") return;
  for (const name of ["isUserVerifyingPlatformAuthenticatorAvailable", "isConditionalMediationAvailable"]) {
    if (typeof PublicKeyCredential[name] === "function") {
      define(PublicKeyCredential, name, { [name]() { return Promise.resolve(false); } }[name]);
    }
  }
  const getClientCapabilities = PublicKeyCredential.getClientCapabilities;
  if (typeof getClientCapabilities === "function") {
    define(PublicKeyCredential, "getClientCapabilities", { getClientCapabilities() {
      return getClientCapabilities.call(PublicKeyCredential).then((capabilities) => ({
        ...capabilities,
        conditionalCreate: false,
        conditionalGet: false,
        hybridTransport: false,
        immediateGet: false,
        passkeyPlatformAuthenticator: false,
        userVerifyingPlatformAuthenticator: false,
      }));
    } }.getClientCapabilities);
  }
})();`;

const disableWebAuthn = async (context: BrowserContext) => {
  try {
    await context.addInitScript(WEBAUTHN_UNAVAILABLE_SCRIPT);
    return context;
  } catch (cause) {
    await context.close().catch(constVoid);
    throw cause;
  }
};

interface CdpSession {
  send(method: string, params?: object): Promise<unknown>;
  createChildSession(...args: ReadonlyArray<unknown>): CdpSession;
}

// Chrome kills the renderer of a worker whose navigator.setAppBadge fails. Playwright
// resumes each worker itself, so the stub can only go in ahead of that resume through
// its in-process session; without it nothing is stubbed.
const stubWorkerBadges = (client: Browser | BrowserContext) => {
  const { _connection: connection } = client as unknown as {
    readonly _connection?: {
      readonly toImpl?: (
        client: unknown,
      ) =>
        | { readonly _session?: CdpSession; readonly _browser?: { readonly _session?: CdpSession } }
        | undefined;
    };
  };
  const impl = connection?.toImpl?.(client);
  const root = impl?._browser?._session ?? impl?._session;
  if (!root) return;
  const createChildSession = root.createChildSession.bind(root);
  root.createChildSession = (...args) => {
    const session = createChildSession(...args);
    const send = session.send.bind(session);
    session.send = (method, params) => {
      if (method === "Runtime.runIfWaitingForDebugger") {
        void send("Runtime.evaluate", { expression: BADGE_STUB }).catch(constVoid);
      }
      return send(method, params);
    };
    return session;
  };
};

interface Options {
  readonly profilesDir: string;
  readonly executable: () => Promise<string>;
  /**
   * Resolved at each launch, so a display can start on demand. Falls back to the
   * server's own environment when no resolver is given.
   */
  readonly env?: () => NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv>;
  /** The host running the server; Linux launches add display and keyring flags. */
  readonly platform?: NodeJS.Platform;
  /** The pinned Chrome version, named in the headless user agent off Linux. */
  readonly chromeVersion: string;
  /**
   * A path that starts `executable`, such as one that moves Chrome out of the server's cgroup.
   * Released after the whole launch call, since Playwright retries the same path after a glibc race.
   */
  readonly launcher?: (
    executable: string,
  ) => Promise<{ readonly path: string; readonly release: () => Promise<void> } | undefined>;
  readonly diagnose?: (executable: string, cause: unknown) => Promise<unknown>;
  /** Closes the shared browser once it has held no context for this long. */
  readonly idleBrowserMs?: number;
  readonly onContextClose?: (context: BrowserContext) => void;
  readonly browserType?: Pick<BrowserType, "launch" | "launchPersistentContext">;
  readonly fs?: Pick<typeof NodeFSP, "mkdir" | "rm">;
}

export class ServerBrowserContexts {
  private readonly options: Options;
  private readonly contexts = new Map<string, Promise<BrowserContext>>();
  private readonly clearing = new Map<string, Promise<void>>();
  private browser: Promise<Browser> | undefined;
  private closing: Promise<void> | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingSharedContexts = 0;

  constructor(options: Options) {
    this.options = options;
  }

  private chromium() {
    return this.options.browserType ?? loadPlaywright().chromium;
  }

  private fs() {
    return this.options.fs ?? NodeFSP;
  }

  private async launchOptions() {
    // A missing display fails fast, before the first-launch browser download starts.
    const env = await (this.options.env?.() ?? process.env);
    const executable = await this.options.executable();
    const platform = this.options.platform ?? HostProcess.Platform.defaultValue();
    // Only Linux has Xvfb to hold a headed window; elsewhere it would land on the user's desktop.
    const headed = platform === "linux";
    const userAgent = headed ? null : headlessUserAgent(this.options.chromeVersion, platform);
    return {
      executable,
      env,
      args: [
        "--disable-gpu",
        "--force-device-scale-factor=2",
        // FedCM and digital-credential requests wait on browser UI the screencast never
        // shows, as passkey prompts do; without these features they reject at once.
        "--disable-blink-features=AutomationControlled,FedCm,WebIdentityDigitalCredentials,WebIdentityDigitalCredentialsCreation",
        // Linux: keep the keyring off the bus and let the window open on either X11 or Wayland.
        ...(headed ? ["--password-store=basic", "--ozone-platform-hint=auto"] : []),
        // A page's override never reaches its workers, so the browser itself must name Chrome.
        ...(userAgent ? [`--user-agent=${userAgent}`] : []),
      ],
      ignoreDefaultArgs: ["--enable-automation"],
      // Full Chrome, never the headless shell: sign-in flows, such as Google's, reject
      // the shell. Off Linux it runs headless, as upstream does, so no window appears.
      headless: !headed,
      // Only an explicit operator opt-out disables sandboxing. Launch errors never do.
      chromiumSandbox: !sandboxDisabled(env),
    };
  }

  private async launch<A>(executable: string, start: (executablePath: string) => Promise<A>) {
    let release: (() => Promise<void>) | undefined;
    try {
      const launcher = await this.options.launcher?.(executable);
      release = launcher?.release;
      return await start(launcher?.path ?? executable);
    } catch (cause) {
      throw (await this.options.diagnose?.(executable, cause)) ?? cause;
    } finally {
      await release?.().catch(constVoid);
    }
  }

  private sharedBrowser() {
    if (!this.browser) {
      const launched = this.launchOptions().then(async ({ executable, ...options }) => {
        const chromium = this.chromium();
        const browser = await this.launch(executable, (executablePath) =>
          chromium.launch({ ...options, executablePath }),
        );
        stubWorkerBadges(browser);
        browser.on("disconnected", () => {
          if (this.browser === launched) this.browser = undefined;
        });
        return browser;
      });
      this.browser = launched;
      void launched.catch(() => {
        if (this.browser === launched) this.browser = undefined;
      });
    }
    return this.browser;
  }

  private async sharedContext(options?: Parameters<Browser["newContext"]>[0]) {
    clearTimeout(this.idleTimer);
    this.pendingSharedContexts++;
    const launched = this.sharedBrowser();
    try {
      const context = await (await launched).newContext(options);
      context.on("close", () => this.retireWhenIdle(launched));
      return await disableWebAuthn(context);
    } finally {
      this.pendingSharedContexts--;
      this.retireWhenIdle(launched);
    }
  }

  private retireWhenIdle(launched: Promise<Browser>) {
    const delay = this.options.idleBrowserMs;
    if (delay === undefined || this.closing || this.pendingSharedContexts > 0) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.retire(launched), delay);
    this.idleTimer.unref();
  }

  private async retire(launched: Promise<Browser>) {
    const browser = await launched.catch(() => undefined);
    if (!browser || this.browser !== launched || this.pendingSharedContexts > 0) return;
    if (browser.contexts().length > 0) return;
    // Cleared first, so a request during the close launches a fresh browser.
    this.browser = undefined;
    await browser.close().catch(constVoid);
  }

  contextFor(profileId: string, isolationKey?: string): Promise<BrowserContext> {
    if (this.closing) return Promise.reject(new Error("The preview browser is closed."));
    const key = JSON.stringify([profileId, isolationKey ?? null]);
    const cached = this.contexts.get(key);
    if (cached) return cached;
    const cleared = this.clearing.get(key)?.catch(constVoid) ?? Promise.resolve();
    const pending = cleared
      .then(() => {
        if (this.closing) throw new Error("The preview browser is closed.");
        return this.createContext(profileId, isolationKey);
      })
      .then(async (context) => {
        context.on("close", () => {
          if (this.contexts.get(key) === pending) this.contexts.delete(key);
          this.options.onContextClose?.(context);
        });
        // Headed Chrome (Linux) exits when its last tab closes, so keep one blank anchor page.
        const [anchor, ...extraPages] = context.pages();
        for (const page of extraPages) await page.close().catch(constVoid);
        if (anchor && anchor.url() !== "about:blank") {
          await anchor
            .goto("about:blank", { waitUntil: "commit", timeout: 5_000 })
            .catch(constVoid);
        }
        if (this.closing) {
          await context.close().catch(constVoid);
          throw new Error("The preview browser is closed.");
        }
        return context;
      });
    this.contexts.set(key, pending);
    void pending.catch(() => {
      if (this.contexts.get(key) === pending) this.contexts.delete(key);
    });
    return pending;
  }

  private async createContext(profileId: string, isolationKey?: string) {
    const contextOptions = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 };
    if (isolationKey !== undefined || profileId === INCOGNITO_BROWSER_PROFILE_ID) {
      return this.sharedContext(contextOptions);
    }
    const directory = this.profileDirectory(profileId);
    await this.fs().mkdir(directory, { recursive: true });
    const { executable, ...options } = await this.launchOptions();
    const chromium = this.chromium();
    const context = await this.launch(executable, (executablePath) =>
      chromium.launchPersistentContext(directory, {
        ...options,
        ...contextOptions,
        executablePath,
      }),
    );
    stubWorkerBadges(context);
    return disableWebAuthn(context);
  }

  private profileDirectory(profileId: string) {
    const encoded = encodeURIComponent(profileId);
    return NodePath.join(
      this.options.profilesDir,
      profileId === "." || profileId === ".." ? encoded.replaceAll(".", "%2E") : encoded,
    );
  }

  async scratchPage() {
    if (this.closing) throw new Error("The preview browser is closed.");
    const context = await this.sharedContext();
    try {
      const page = await context.newPage();
      page.once("close", () => void context.close().catch(constVoid));
      return page;
    } catch (cause) {
      await context.close().catch(constVoid);
      throw cause;
    }
  }

  async connectDesktopPage(endpoint: string) {
    const { chromium } = loadPlaywright();
    // Only a same-machine desktop backend gets the browser channel, so uploads can pass file paths.
    const browser = await chromium.connectOverCDP(endpoint, { isLocal: true, timeout: 15_000 });
    const page = browser.contexts().flatMap((context) => context.pages())[0];
    if (!page) {
      await browser.close().catch(constVoid);
      throw new Error("The desktop tab has no page.");
    }
    return { browser, page };
  }

  async clearProfile(profileId: string) {
    if (profileId === INCOGNITO_BROWSER_PROFILE_ID) return;
    const key = JSON.stringify([profileId, null]);
    const existing = this.clearing.get(key);
    if (existing) return existing;
    const clearing = (async () => {
      const pending = this.contexts.get(key);
      if (pending) {
        this.contexts.delete(key);
        const context = await pending.catch(() => undefined);
        await context?.close();
      }
      await this.fs().rm(this.profileDirectory(profileId), { recursive: true, force: true });
    })();
    this.clearing.set(key, clearing);
    try {
      await clearing;
    } finally {
      if (this.clearing.get(key) === clearing) this.clearing.delete(key);
    }
  }

  close() {
    this.closing ??= this.dispose();
    return this.closing;
  }

  private async dispose() {
    clearTimeout(this.idleTimer);
    await Promise.allSettled([
      ...this.clearing.values(),
      ...[...this.contexts.values()].map(async (pending) => (await pending).close()),
    ]);
    const browser = await this.browser?.catch(() => undefined);
    await browser?.close().catch(constVoid);
    this.contexts.clear();
  }
}
