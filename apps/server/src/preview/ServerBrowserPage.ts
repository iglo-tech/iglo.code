// oxlint-disable effecttsgo/global-date -- Converts Ardia event timestamps to the preview wire format.
import {
  PREVIEW_TITLE_MAX_LENGTH,
  PREVIEW_URL_MAX_LENGTH,
  PreviewPopupPermission,
} from "@t3tools/contracts/preview";
import type {
  PreviewAutomationRequest,
  PreviewAutomationActInput,
  PreviewAutomationEvaluateInput,
  PreviewAutomationWaitForInput,
  PreviewAutomationSnapshotInput,
  PreviewAutomationDialogInput,
} from "@t3tools/contracts/previewAutomation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { BrowserControlInterrupted } from "./SessionControl.ts";
import { delay, type ArdiaCli } from "./ArdiaCli.ts";

const isBrowserControlInterrupted = Schema.is(BrowserControlInterrupted);
export class ServerBrowserOperationError extends Schema.TaggedError<ServerBrowserOperationError>()(
  "ServerBrowserOperationError",
  {
    tag: Schema.String,
    message: Schema.String,
    detail: Schema.optional(Schema.Unknown),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isServerBrowserOperationError = Schema.is(ServerBrowserOperationError);

export const toOperationError = (
  cause: unknown,
  timeoutMs?: number,
): ServerBrowserOperationError => {
  if (isBrowserControlInterrupted(cause))
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationControlInterruptedError",
      message: cause.message,
      detail: cause.reason,
    });
  if (isServerBrowserOperationError(cause)) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  const firstLine = message.split("\n")[0] ?? message;
  if (cause instanceof Error && cause.name === "TimeoutError") {
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationTimeoutError",
      message: firstLine,
      detail: timeoutMs === undefined ? undefined : { timeoutMs },
    });
  }
  if (/while parsing selector|Unknown engine|Unexpected token/i.test(message)) {
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationInvalidSelectorError",
      message: firstLine,
    });
  }
  if (/not an <input>|not editable|not an editable/i.test(message)) {
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationTargetNotEditableError",
      message: firstLine,
    });
  }
  return new ServerBrowserOperationError({
    tag: "PreviewAutomationExecutionError",
    message: firstLine,
  });
};

const boxResult = Schema.decodeUnknownSync(
  Schema.Struct({
    x: Schema.Number,
    y: Schema.Number,
    width: Schema.Number,
    height: Schema.Number,
  }),
);
const record = Schema.Record(Schema.String, Schema.Unknown);
const cdpResult = Schema.decodeUnknownSync(Schema.Struct({ result: record }));
const state = Schema.decodeUnknownSync(
  Schema.Struct({
    url: Schema.String,
    title: Schema.String,
    loading: Schema.Boolean,
    visibleText: Schema.String,
    popupPermission: Schema.optional(
      PreviewPopupPermission.pipe(Schema.catchDecoding(() => Effect.succeedNone)),
    ),
  }),
);
const evaluated = Schema.decodeUnknownSync(
  Schema.Struct({ result: record, exceptionDetails: Schema.optional(record) }),
);
// Keep the pre-edit value in the renderer, including for password fields. A successful
// Input.insertText response only means Chromium accepted the command.
const observeEdit = (target: string) => `(() => {
  let el = document.activeElement;
  while (el) {
    const inner = el.shadowRoot?.activeElement ?? el.contentDocument?.activeElement;
    if (!inner) break;
    el = inner;
  }
  if (!el || !(el.isContentEditable || el.matches("input,textarea"))) return null;
  const selector = ${JSON.stringify(target)};
  if (selector && CSS.supports("selector(" + selector + ")") && !el.matches(selector)) return null;
  const read = () => el.isContentEditable ? el.innerText.replace(/\\u00a0/g, " ") : el.value;
  const before = read();
  const start = el.selectionStart, end = el.selectionEnd;
  return (text, clear) => {
    if (!el.isConnected) return false;
    const after = read();
    text = text.replace(/\\r\\n?/g, "\\n");
    if (clear) return after === text;
    if (typeof start === "number" && typeof end === "number") {
      return after === before.slice(0, start) + text + before.slice(end);
    }
    return after !== before && after.includes(text);
  };
})()`;
const dialogStatus = Schema.decodeUnknownSync(
  Schema.Struct({
    hasDialog: Schema.Boolean,
    type: Schema.optional(Schema.String),
    message: Schema.optional(Schema.String),
    defaultPrompt: Schema.optional(Schema.String),
  }),
);
const openingEvent = Schema.decodeUnknownSync(
  Schema.Struct({
    event: Schema.Struct({
      params: Schema.Struct({
        frameId: Schema.optional(Schema.String),
        url: Schema.optional(Schema.String),
      }),
    }),
  }),
);
const consoleLog = Schema.decodeUnknownSync(
  Schema.Struct({
    messages: Schema.Array(
      Schema.Struct({ type: Schema.String, text: Schema.String, timestamp: Schema.Number }),
    ),
  }),
);
const networkLog = Schema.decodeUnknownSync(
  Schema.Struct({
    requests: Schema.Array(
      Schema.Struct({
        url: Schema.String,
        method: Schema.String,
        status: Schema.optional(Schema.NullOr(Schema.Number)),
        timestamp: Schema.Number,
        failed: Schema.optional(Schema.Boolean),
      }),
    ),
  }),
);
const editable = Schema.decodeUnknownSync(Schema.Struct({ editable: Schema.Boolean }));
const selected = Schema.decodeUnknownSync(Schema.Struct({ selected: Schema.Array(Schema.String) }));
const tree = Schema.decodeUnknownSync(Schema.Struct({ snapshot: Schema.String }));
const viewport = Schema.decodeUnknownSync(Schema.Struct({ width: Schema.Int, height: Schema.Int }));
const capture = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.String }));
const isTimeout = (error: unknown) => error instanceof Error && error.name === "TimeoutError";
// Chromium answers Page.navigate only once the navigation commits, and while it is pending
// Ardia holds later commands on the session and Chromium holds renderer commands. Bound it.
const NAVIGATION_COMMIT_MS = 5000;
const POPUP_SETTLE_MS = 1000;
const ARMED_MS = 20_000;
const remainingMs = (deadlineMs: number) => Math.max(1, Math.floor(deadlineMs - performance.now()));
const locator = (source: string) => source.replace(/^aria-ref=(e\d+)$/, "@$1");
const argument = (value: string) => {
  if (value.startsWith("-") || value.includes("\0"))
    throw new Error("Invalid Ardia command argument.");
  return value;
};

// These APIs open browser or system UI that the preview stream cannot show, and it blocks the
// tab. Hiding them makes sites fall back to page UI (passwords, <input type=file>, buttons).
const HIDE_BROWSER_UI = `(() => {
  const hide = (target, names) => {
    for (const name of names) delete target[name];
  };
  hide(window, [
    "PublicKeyCredential",
    "IdentityCredential",
    "DigitalCredential",
    "PaymentRequest",
    "showOpenFilePicker",
    "showSaveFilePicker",
    "showDirectoryPicker",
    "EyeDropper",
  ]);
  hide(Navigator.prototype, ["bluetooth", "usb", "serial", "hid", "share", "canShare"]);
  hide(window.MediaDevices?.prototype ?? {}, ["getDisplayMedia"]);
  window.print = () => {};
  const proto = window.CredentialsContainer?.prototype;
  for (const name of ["create", "get"]) {
    const original = proto?.[name];
    if (typeof original !== "function") continue;
    Object.defineProperty(proto, name, {
      configurable: true,
      writable: true,
      value: {
        [name](options) {
          if (options?.publicKey || options?.identity || options?.digital)
            return Promise.reject(new DOMException("Not supported in this browser.", "NotSupportedError"));
          return original.apply(this, arguments);
        },
      }[name],
    });
  }
})();`;
// Ardia cannot see a permission prompt that opened before it attached. Keep the native
// WindowProxy and opener, but let a new window start its first navigation after the init script.
const PREPARE_POPUPS = String.raw`(() => {
  const prepared = Symbol.for("iglo.preparePopups");
  if (document[prepared]) return;
  document[prepared] = true;
  const open = window.open;
  const start = Symbol.for("iglo.startPopup");
  const disabled = /(?:^|,)\s*(?:noopener|noreferrer)\s*=\s*(?:no|false|0)\s*(?=,|$)/gi;
  window.open = function (url, name = "", features = "") {
    const target = (typeof url === "string" || url instanceof URL) && url && URL.parse(url, document.baseURI);
    if (!target || !["http:", "https:"].includes(target.protocol) ||
        typeof name !== "string" || (name.startsWith("_") && name.toLowerCase() !== "_blank") ||
        typeof features !== "string" || /noopener|noreferrer|attributionsrc/i.test(features.replace(disabled, "")) ||
        (this && this !== window) || !navigator.userActivation.isActive) {
      return open.apply(this, arguments);
    }
    const child = open.call(window, "", name, features);
    if (!child) return child;
    let initial;
    try {
      if (child.opener === window && child.location.href === "about:blank") initial = child.document;
    } catch {
      // A named window may already be showing a different origin.
    }
    if (!initial || initial[prepared]) return open.apply(this, arguments);
    const navigate = () => {
      if (initial[start] !== navigate) return;
      delete initial[start];
      child.clearTimeout(fallback);
      if (child.document === initial && child.location.href === "about:blank") {
        child.location.replace(target.href);
        return true;
      }
    };
    const fallback = child.setTimeout(navigate, 5000);
    initial[start] = navigate;
    return child;
  };
})();`;

// Ardia's permission interceptor only takes app tabs. Keep existing site decisions and
// report actual requests separately from windows whose first scripts we could not observe.
const popupPermissions = (late: boolean) => `(() => {
  const key = Symbol.for("iglo.popupPermission");
  if (key in document) return;
  let waiting = 0;
  const missed = ${late} && location.href !== "about:blank" ? { state: "monitoringStartedLate" } : undefined;
  let last;
  const page = document;
  Object.defineProperty(page, key, {
    get: () => {
      if (waiting) return { state: "waiting", name: "geolocation" };
      let outcome = last ?? missed;
      if (!page.defaultView?.length) return outcome;
      for (const frame of page.querySelectorAll("iframe,frame")) {
        const permission = frame.contentDocument?.[key];
        if (permission?.state === "waiting") return permission;
        if (permission && (!outcome || permission.state === "notGranted")) outcome = permission;
      }
      return outcome;
    },
  });
  const blocked = (name) => { last = { state: "notGranted", name }; };
  const wrap = (target, name, permissionsOf, deny) => {
    const original = target?.[name];
    if (typeof original !== "function") return;
    Object.defineProperty(target, name, {
      configurable: true,
      writable: true,
      value: {
        async [name](...args) {
          const names = permissionsOf(...args);
          if (!names.length) return original.apply(this, args);
          const states = await Promise.all(
            names.map((permission) =>
              navigator.permissions.query({ name: permission }).then(
                (status) => status.state,
                () => "prompt",
              ),
            ),
          );
          const prompt = states.indexOf("prompt");
          if (prompt >= 0) {
            blocked(names[prompt]);
            return deny(...args);
          }
          const denied = states.indexOf("denied");
          if (denied >= 0) blocked(names[denied]);
          else if (names.includes(last?.name)) last = undefined;
          return original.apply(this, args);
        },
      }[name],
    });
  };
  const refuse = () => {
    throw new DOMException("Permission denied", "NotAllowedError");
  };
  wrap(window.Notification, "requestPermission", () => ["notifications"], (callback) => {
    if (typeof callback === "function") callback("default");
    return "default";
  });
  wrap(window.PushManager?.prototype, "subscribe", () => ["notifications"], refuse);
  wrap(
    window.MediaDevices?.prototype,
    "getUserMedia",
    (constraints) => [
      ...(constraints?.audio ? ["microphone"] : []),
      ...(constraints?.video ? ["camera"] : []),
    ],
    refuse,
  );
  for (const name of ["getUserMedia", "webkitGetUserMedia"]) {
    const original = Navigator.prototype[name];
    if (typeof original !== "function" || !navigator.mediaDevices?.getUserMedia) continue;
    Navigator.prototype[name] = function (constraints, success, failure) {
      if (this !== navigator || typeof success !== "function" || typeof failure !== "function") {
        return original.apply(this, arguments);
      }
      this.mediaDevices.getUserMedia(constraints).then(success, failure);
    };
  }
  wrap(Navigator.prototype, "requestMIDIAccess", () => ["midi"], refuse);
  wrap(window.Clipboard?.prototype, "read", () => ["clipboard-read"], refuse);
  wrap(window.Clipboard?.prototype, "readText", () => ["clipboard-read"], refuse);
  wrap(window, "queryLocalFonts", () => ["local-fonts"], refuse);
  wrap(window, "getScreenDetails", () => ["window-management"], refuse);
  wrap(window.IdleDetector, "requestPermission", () => ["idle-detection"], () => "denied");
  const geo = window.Geolocation?.prototype;
  if (!geo) return;
  const ready = async (signal) => {
    const permission = await navigator.permissions.query({ name: "geolocation" }).catch(() => null);
    if (signal?.aborted) return false;
    if (!permission) {
      blocked("geolocation");
      return false;
    }
    if (permission.state === "prompt") {
      waiting++;
      await new Promise(resolve => {
        const done = () => {
          permission.removeEventListener("change", done);
          signal?.removeEventListener("abort", done);
          clearTimeout(timer);
          waiting--;
          resolve();
        };
        const timer = setTimeout(done, 5000);
        signal?.addEventListener("abort", done);
        permission.addEventListener("change", done);
      });
    }
    if (signal?.aborted) return false;
    if (permission.state !== "granted") blocked("geolocation");
    else if (last?.name === "geolocation") last = undefined;
    return permission.state !== "prompt";
  };
  const unavailable = (error) => error?.({ code: 1, PERMISSION_DENIED: 1, message: "Permission denied" });
  const get = geo.getCurrentPosition;
  geo.getCurrentPosition = function (success, error, options) {
    if (typeof success !== "function") return get.apply(this, arguments);
    ready().then(allowed => allowed ? get.call(this, success, error, options) : unavailable(error));
  };
  const watch = geo.watchPosition, clear = geo.clearWatch;
  const watches = new Map();
  let next = 0;
  geo.watchPosition = function (success, error, options) {
    if (typeof success !== "function") return watch.apply(this, arguments);
    const id = --next;
    const controller = new AbortController();
    watches.set(id, () => controller.abort());
    ready(controller.signal).then(allowed => {
      if (controller.signal.aborted) return;
      if (allowed) {
        const actual = watch.call(this, success, error, options);
        watches.set(id, () => clear.call(this, actual));
      }
      else {
        watches.delete(id);
        unavailable(error);
      }
    });
    return id;
  };
  geo.clearWatch = function (id) {
    const cancel = watches.get(id);
    if (!cancel) return clear.call(this, id);
    watches.delete(id);
    cancel();
  };
})();`;
const targetList = Schema.decodeUnknownSync(
  Schema.Struct({
    targetInfos: Schema.Array(
      Schema.Struct({
        targetId: Schema.String,
        type: Schema.String,
        url: Schema.String,
        openerId: Schema.optional(Schema.String),
      }),
    ),
  }),
);
const windowEvents = Schema.decodeUnknownSync(
  Schema.Struct({
    sessionId: Schema.optional(Schema.NullOr(Schema.String)),
    events: Schema.Array(
      Schema.Struct({
        method: Schema.String,
        params: Schema.Struct({
          url: Schema.optional(Schema.String),
          targetInfo: Schema.optional(
            Schema.Struct({
              targetId: Schema.String,
              openerId: Schema.optional(Schema.String),
              url: Schema.optional(Schema.String),
            }),
          ),
        }),
      }),
    ),
  }),
);
const siteLocation = Schema.decodeUnknownSync(
  Schema.Struct({ location: Schema.Struct({ isDefault: Schema.Boolean }) }),
);

export interface PopupRequest {
  readonly url: string;
  reported: boolean;
  visible: boolean;
}
type PopupObserver = {
  readonly previous: ReadonlyArray<PopupRequest>;
  readonly adopt: (targetId: string) => {
    readonly ready: Promise<string | undefined>;
    readonly matched: PopupRequest | undefined;
  };
};

export class ArdiaPage {
  readonly cli: ArdiaCli;
  readonly target: Awaited<ReturnType<ArdiaCli["open"] | ArdiaCli["adopt"]>>;
  private readonly locatedOrigins = new Set<string>();
  private armedSession: string | null | undefined;
  private lastReadAt = 0;
  private windowReads = Promise.resolve();
  private size: { readonly width: number; readonly height: number } | undefined;
  constructor(cli: ArdiaCli, target: ArdiaPage["target"]) {
    this.cli = cli;
    this.target = target;
  }
  async close() {
    if (this.target.tabId === null)
      await this.send("Target.closeTarget", { targetId: this.target.targetId }, 5000).catch(
        () => undefined,
      );
    await this.cli.close(this.target.session);
  }
  /** Every open page in the browser, including popup windows. */
  async pages(timeoutMs?: number) {
    const { targetInfos } = targetList(await this.send("Target.getTargets", {}, timeoutMs));
    return targetInfos.filter((info) => info.type === "page");
  }
  async resize(
    size: { readonly width: number; readonly height: number },
    deadlineMs = performance.now() + 5000,
  ) {
    this.size = size;
    await this.send(
      "Emulation.setDeviceMetricsOverride",
      { ...size, deviceScaleFactor: 1, mobile: false },
      remainingMs(deadlineMs),
    );
  }
  /** Ardia reattaches a session after 30 idle seconds, which turns all of this off again. */
  async arm(deadlineMs = performance.now() + 5000) {
    if (this.target.tabId === null) {
      // Ardia delivers input to a background tab a page opened only while its focus is emulated.
      await this.send(
        "Emulation.setFocusEmulationEnabled",
        { enabled: true },
        remainingMs(deadlineMs),
      );
      if (this.size) await this.resize(this.size, deadlineMs);
    }
    await this.send("Page.enable", {}, remainingMs(deadlineMs));
    await this.send(
      "Target.setDiscoverTargets",
      { discover: true, filter: [{ type: "page" }] },
      remainingMs(deadlineMs),
    );
    // Reattaching a viewer must not clear requests made while it was viewing another tab.
    this.armedSession ??= (await this.readWindowEvents(deadlineMs)).sessionId;
  }
  /** Costs nothing between actions that follow each other. */
  ensureArmed(deadlineMs: number, observer: PopupObserver) {
    if (this.armedSession && performance.now() - this.lastReadAt < ARMED_MS) return undefined;
    return this.openedWindows(deadlineMs, observer);
  }
  private async readWindowEvents(deadlineMs: number) {
    const read = windowEvents(
      await this.cli.browse(
        this.target.session,
        ["cdp", "events", "--match", "Page.windowOpen,Target.targetCreated", "--clear"],
        undefined,
        remainingMs(deadlineMs),
      ),
    );
    this.lastReadAt = performance.now();
    return read;
  }
  /**
   * Adopt new windows and pair them with requests before redirects change their addresses.
   * Reading clears Ardia's buffer, so one read at a time pairs both events of a window.
   */
  openedWindows(deadlineMs: number, observer: PopupObserver) {
    const result = this.windowReads.then(() => this.readOpenedWindows(deadlineMs, observer));
    this.windowReads = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  private async readOpenedWindows(deadlineMs: number, observer: PopupObserver) {
    const earlier = [...observer.previous];
    const resolved: PopupRequest[] = [];
    const requested: string[] = [];
    const read = async () => {
      // Reading clears the buffer. A later timeout can't undo the events already consumed.
      const batch = await this.readWindowEvents(deadlineMs).catch(() => undefined);
      if (!batch) return false;
      const { sessionId, events } = batch;
      for (const { method, params } of events) {
        if (method === "Page.windowOpen") {
          requested.push((params.url ?? "").slice(0, PREVIEW_URL_MAX_LENGTH));
          continue;
        }
        const target = params.targetInfo;
        if (target?.openerId !== this.target.targetId) continue;
        const { ready, matched } = observer.adopt(target.targetId);
        // The background sweep can see a delayed target before its event reaches the opener.
        if (matched) {
          const index = earlier.indexOf(matched);
          if (index >= 0) earlier.splice(index, 1);
          const retry = requested.indexOf(matched.url);
          if (retry >= 0 && (matched.reported || !matched.visible)) requested.splice(retry, 1);
          continue;
        }
        // A target may have no URL yet. Reuse adoption's first address when a match is ambiguous.
        const address =
          target.url || (earlier.length || requested.length > 1 ? await ready : undefined);
        // A lookup still pending at the deadline cannot settle a different request.
        // Keep the candidates for the next sweep, which can match the target by its address.
        if (address === "") continue;
        const url = address?.slice(0, PREVIEW_URL_MAX_LENGTH);
        const current = requested.indexOf(url ?? "");
        // A retry at the same address takes precedence over a reported or dismissed failure.
        const late = url
          ? earlier.findIndex(
              (item) => item.url === url && (current < 0 || (item.visible && !item.reported)),
            )
          : -1;
        if (late >= 0) resolved.push(...earlier.splice(late, 1));
        else if (requested.length) requested.splice(Math.max(0, current), 1);
      }
      if (!sessionId || sessionId !== this.armedSession) {
        this.armedSession = undefined;
        await this.arm(deadlineMs).catch(() => undefined);
      }
      return true;
    };
    await read();
    // The renderer reports the request before the browser process announces the window.
    const settleBy = Math.min(deadlineMs, performance.now() + POPUP_SETTLE_MS);
    while (requested.length && performance.now() + 150 < settleBy) {
      await delay(150);
      if (performance.now() >= settleBy || !(await read())) break;
    }
    return { resolved, blocked: requested };
  }
  browse(...args: string[]) {
    return this.cli.browse(this.target.session, args);
  }
  // Permission prompts are browser UI too: deny them, except location, which allowLocation grants.
  async blockBrowserUi() {
    const popup = this.target.tabId === null;
    const shared = HIDE_BROWSER_UI + PREPARE_POPUPS;
    const script = popup ? shared + popupPermissions(false) : shared;
    const results = await Promise.allSettled([
      this.cli.browse(this.target.session, ["addinitscript", "--stdin"], script, 5000),
      // A popup already runs its first page.
      popup
        ? this.evaluate(shared + popupPermissions(true), false, 5000)
        : this.call("tabs.setInterceptors", {
            tab: this.target.tabId,
            permissions: { mode: "deny" },
            dialogs: { mode: "off" },
            fileChooser: { mode: "off" },
            downloads: { mode: "off" },
          }),
    ]);
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  }
  async startPopup() {
    const started = await this.evaluate('document[Symbol.for("iglo.startPopup")]?.()', false, 5000);
    if (started !== true) return;
    // Reading the renderer between navigation and a synchronous confirm can block the
    // action that needs to report the dialog. Either event makes the next status useful.
    return this.cli
      .browse(
        this.target.session,
        [
          "cdp",
          "wait",
          "Page.domContentEventFired,Page.javascriptDialogOpening",
          "--since",
          "0",
          "--timeout",
          "1s",
        ],
        undefined,
        1500,
      )
      .then((event) => {
        const { frameId, url } = openingEvent(event).event.params;
        return frameId === this.target.targetId ? url?.slice(0, PREVIEW_URL_MAX_LENGTH) : undefined;
      })
      .catch(() => undefined);
  }
  // Ardia can only grant location per origin in the profile's site settings, so it stays
  // granted there. A site the user set explicitly keeps that setting.
  async allowLocation(url: string) {
    const origin = URL.parse(url)?.origin;
    if (!origin || !/^https?:/.test(origin) || this.locatedOrigins.has(origin)) return;
    const site = { profile: this.target.profile, origin };
    if (siteLocation(await this.call("sites.get", site)).location.isDefault)
      await this.call("sites.set", { ...site, type: "location", value: "allow" });
    this.locatedOrigins.add(origin);
  }
  private call(method: string, params: Record<string, unknown>) {
    return this.cli.command(["call", method, "--params", JSON.stringify(params)]);
  }
  async send(method: string, params: Record<string, unknown> = {}, timeoutMs?: number) {
    const data = await this.cli.browse(
      this.target.session,
      [
        "cdp",
        method,
        "--params",
        "-",
        ...(method === "Page.captureScreenshot" &&
        this.cli.platform === "linux" &&
        !this.cli.managed
          ? ["--timeout", "5s"]
          : []),
      ],
      JSON.stringify(params),
      timeoutMs,
    );
    return cdpResult(data).result;
  }
  async evaluate(expression: string, awaitPromise = true, timeout = 10000) {
    const { result, exceptionDetails } = evaluated(
      await this.send(
        "Runtime.evaluate",
        {
          expression,
          awaitPromise,
          returnByValue: true,
          timeout,
        },
        timeout + 2000,
      ),
    );
    if (exceptionDetails) {
      // A thrown string, boolean or null has a value but no description.
      const thrown =
        "value" in result ? `${exceptionDetails.text} ${result.value}` : exceptionDetails.text;
      throw new Error(String(result.description ?? thrown));
    }
    const value = "value" in result ? result.value : (result.description ?? null);
    if (Buffer.byteLength(JSON.stringify(value ?? null)) > 64000)
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationResultTooLargeError",
        message: "Evaluation exceeded 64000 bytes.",
      });
    return value;
  }
  async dialog(timeoutMs?: number) {
    const current = dialogStatus(
      await this.cli.browse(this.target.session, ["dialog", "status"], undefined, timeoutMs),
    );
    return current.hasDialog
      ? {
          type: current.type ?? "alert",
          message: current.message ?? "",
          defaultValue: current.defaultPrompt ?? "",
        }
      : null;
  }
  async diagnostics() {
    const consoleEntries = await this.browse("console")
      .then(consoleLog)
      .then(({ messages }) =>
        messages.slice(-100).map((row) => ({
          level: row.type,
          text: row.text.slice(0, 2000),
          timestamp: new Date(row.timestamp).toISOString(),
        })),
      )
      .catch(() => []);
    const networkEntries = await this.browse("network", "requests")
      .then(networkLog)
      .then(({ requests }) =>
        requests.slice(-100).map((row) => ({
          url: row.url.slice(0, 2048),
          method: row.method,
          status: row.status ?? null,
          failed: row.failed ?? false,
          timestamp: new Date(row.timestamp).toISOString(),
        })),
      )
      .catch(() => []);
    return { consoleEntries, networkEntries };
  }
  async read(includeText = false, timeoutMs?: number) {
    const permission =
      this.target.tabId === null
        ? `popupPermission: Symbol.for("iglo.popupPermission") in document
            ? document[Symbol.for("iglo.popupPermission")]
            : location.href !== "about:blank" ? {state:"monitoringStartedLate"} : undefined,`
        : "";
    return state(
      await this.evaluate(
        `({${permission}url:location.href.slice(0,2048),title:document.title.slice(0,${PREVIEW_TITLE_MAX_LENGTH}),loading:document.readyState!=="complete",visibleText:${includeText ? '(document.body?.innerText??"").slice(0,15000)' : '""'}})`,
        true,
        timeoutMs,
      ),
    );
  }
  /**
   * Without a deadline an uncommitted navigation keeps loading in the background and this
   * returns false. With one, an agent gets a timeout and the tab is back on its last page.
   */
  async navigate(url: string, readiness = "load", deadlineMs?: number) {
    const remaining = () =>
      deadlineMs === undefined
        ? NAVIGATION_COMMIT_MS
        : Math.max(1, Math.floor(deadlineMs - performance.now()));
    // Grant before the page loads, so it can ask for location on its first load.
    await Promise.race([
      this.allowLocation(url).catch(() => undefined),
      delay(Math.min(1000, remaining())),
    ]);
    let result: Record<string, unknown>;
    try {
      result = await this.send("Page.navigate", { url }, remaining());
    } catch (error) {
      if (!isTimeout(error)) throw error;
      if (deadlineMs === undefined) return false;
      await this.send("Page.stopLoading", {}, NAVIGATION_COMMIT_MS).catch(() => undefined);
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationTimeoutError",
        message:
          "The page did not respond in time, so loading was stopped. Retry with a longer timeoutMs if the server is slow.",
      });
    }
    if (result.errorText) throw new Error(String(result.errorText));
    if (readiness !== "none") {
      const waitMs = deadlineMs === undefined ? 25000 : remaining();
      const event = readiness === "load" ? "load" : "domcontentloaded";
      await this.cli.browse(
        this.target.session,
        ["wait", "--load", event, "--timeout", String(waitMs)],
        undefined,
        waitMs + 2000,
      );
    }
    return true;
  }
  async snapshot(input: PreviewAutomationSnapshotInput) {
    const metadata = await this.read(true).catch((error: unknown) => {
      if (!isTimeout(error)) throw error;
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationTimeoutError",
        message:
          "The page is still loading and does not answer yet. Check preview_status, wait, or navigate elsewhere.",
      });
    });
    const accessibilityTree = tree(await this.browse("snapshot", "-i")).snapshot;
    if (input.pixelsRequired === false && !input.fullScreenshot) {
      const size = viewport(await this.evaluate("({width:innerWidth,height:innerHeight})"));
      return {
        ...metadata,
        accessibilityTree,
        ...(await this.diagnostics()),
        actionTimeline: [],
        screenshot: size,
      };
    }
    const { data } = capture(
      await this.send("Page.captureScreenshot", { format: "png", fromSurface: true }).catch(
        (error: unknown) => {
          if (
            this.cli.platform === "linux" &&
            !this.cli.managed &&
            error instanceof Error &&
            /didn't answer|timed out|timeout/i.test(error.message)
          ) {
            throw new ServerBrowserOperationError({
              tag: "PreviewAutomationTimeoutError",
              message:
                "Ardia returned no frame. KDE can stop rendering when all displays are off. Wake a display or request a snapshot without an image.",
            });
          }
          throw error;
        },
      ),
    );
    const bytes = Buffer.from(data, "base64");
    const size = { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    return {
      ...metadata,
      accessibilityTree,
      ...(await this.diagnostics()),
      actionTimeline: [],
      screenshot: input.pixelsRequired === false ? size : { mimeType: "image/png", data, ...size },
      ...(input.fullScreenshot ? { fullScreenshot: { ...size, data } } : {}),
    };
  }

  async operate(request: PreviewAutomationRequest, deadline: number) {
    const checkDeadline = () => {
      if (performance.now() >= deadline)
        throw new ServerBrowserOperationError({
          tag: "PreviewAutomationTimeoutError",
          message: "Ardia command timed out.",
        });
    };
    checkDeadline();
    const input = request.input as PreviewAutomationActInput;
    const target = argument(locator(input?.locator ?? input?.selector ?? ""));
    switch (request.operation) {
      case "snapshot":
        return this.snapshot((request.input as PreviewAutomationSnapshotInput) ?? {});
      case "evaluate": {
        const evaluation = request.input as PreviewAutomationEvaluateInput;
        return this.evaluate(
          evaluation.expression,
          evaluation.awaitPromise,
          Math.max(1, Math.floor(deadline - performance.now())),
        );
      }
      case "waitFor": {
        const conditions = request.input as PreviewAutomationWaitForInput;
        if (target)
          await this.browse(
            "wait",
            target,
            "--timeout",
            String(Math.max(1, Math.floor(deadline - performance.now()))),
          );
        while (performance.now() < deadline) {
          if (
            await this.evaluate(
              `location.href.includes(${JSON.stringify(conditions.urlIncludes ?? "")}) && (document.body?.innerText??"").includes(${JSON.stringify(conditions.text ?? "")})`,
            )
          )
            return;
          await delay(120);
        }
        throw new ServerBrowserOperationError({
          tag: "PreviewAutomationTimeoutError",
          message: "The page did not match in time.",
        });
      }
      case "type": {
        if (target) {
          if (!editable(await this.browse("is", "editable", target)).editable)
            throw new ServerBrowserOperationError({
              tag: "PreviewAutomationTargetNotEditableError",
              message: "The target is not editable.",
            });
          checkDeadline();
          await this.browse("focus", target);
        }
        checkDeadline();
        if (!input.text && !input.clear) return;
        const { result } = evaluated(
          await this.send("Runtime.evaluate", { expression: observeEdit(target) }),
        );
        const objectId = result.objectId;
        if (typeof objectId !== "string")
          throw new ServerBrowserOperationError({
            tag: "PreviewAutomationTargetNotEditableError",
            message: "The requested editable field does not have focus.",
          });
        try {
          checkDeadline();
          if (input.clear)
            await this.send("Input.dispatchKeyEvent", {
              type: "rawKeyDown",
              key: "a",
              code: "KeyA",
              commands: ["selectAll"],
            });
          checkDeadline();
          if (input.clear && !input.text) await this.browse("press", "Backspace");
          else await this.send("Input.insertText", { text: input.text });
          const verified = evaluated(
            await this.send("Runtime.callFunctionOn", {
              objectId,
              functionDeclaration: "function(text, clear) { return this(text, clear) }",
              arguments: [{ value: input.text }, { value: !!input.clear }],
              returnByValue: true,
            }),
          );
          if (verified.result.value !== true)
            throw new ServerBrowserOperationError({
              tag: "PreviewAutomationExecutionError",
              message:
                "The field did not retain the edit. Check focus and the field value before retrying.",
            });
        } finally {
          await this.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
        }
        return;
      }
      case "click":
      case "hover": {
        if (target && request.operation === "hover") {
          await this.browse("hover", target);
          return;
        }
        if (target && (!input.button || input.button === "left") && (input.clickCount ?? 1) === 1) {
          await this.browse("click", target);
          return;
        }
        let x = input.x,
          y = input.y;
        if (target) {
          await this.browse("hover", target);
          const box = boxResult(await this.browse("get", "box", target));
          x = box.x + box.width / 2;
          y = box.y + box.height / 2;
        }
        if (request.operation === "hover")
          await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        else
          for (let clickCount = 1; clickCount <= (input.clickCount ?? 1); clickCount++) {
            for (const type of ["mousePressed", "mouseReleased"])
              await this.send("Input.dispatchMouseEvent", {
                type,
                x,
                y,
                clickCount,
                button: input.button ?? "left",
              });
          }
        return;
      }
      case "press":
        await this.browse("press", argument([...(input.modifiers ?? []), input.key].join("+")));
        return;
      case "select":
        return selected(await this.browse("select", target, ...(input.values ?? []).map(argument)));
      case "drag":
        await this.browse(
          "drag",
          argument(locator(input.source!)),
          argument(locator(input.target!)),
        );
        return;
      case "upload":
        if (!target) throw new Error("Choose a file input with locator to upload in Ardia.");
        await this.browse("upload", target, ...(input.paths ?? []).map(argument));
        return;
      case "scroll": {
        let x = 1,
          y = 1;
        if (target) {
          const box = boxResult(await this.browse("get", "box", target));
          x = box.x + 1;
          y = box.y + 1;
        }
        await this.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x,
          y,
          deltaX: input.deltaX ?? 0,
          deltaY: input.deltaY ?? 0,
        });
        return;
      }
      case "dialog": {
        const dialog = request.input as PreviewAutomationDialogInput;
        await this.send("Page.handleJavaScriptDialog", {
          accept: dialog.accept,
          promptText: dialog.promptText,
        });
        return;
      }
      default:
        throw new Error("Unsupported Ardia operation.");
    }
  }
}
