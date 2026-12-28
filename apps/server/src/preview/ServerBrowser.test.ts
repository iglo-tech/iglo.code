import * as NodeVM from "node:vm";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PreviewAutomationStatus } from "@t3tools/contracts/previewAutomation";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as NodeOS from "node:os";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Broker from "../mcp/PreviewAutomationBroker.ts";
import * as Manager from "./Manager.ts";
import * as ServerBrowser from "./ServerBrowser.ts";
const testThread = {
  threadId: ThreadId.make("browser-test-thread"),
  providerSessionId: "agent-a",
  providerInstanceId: ProviderInstanceId.make("codex"),
};
const scope = {
  environmentId: EnvironmentId.make("browser-test-environment"),
  thread: testThread,
  client: undefined,
  requestNamespace: "browser-test",
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
const asSession = (providerSessionId: string) => ({
  ...scope,
  thread: { ...testThread, providerSessionId },
});
const dependencies = Layer.mergeAll(
  Broker.layer,
  Manager.layer,
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(scope.environmentId),
    getDescriptor: Effect.die("unused descriptor"),
  }),
).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-server-browser-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layer = ServerBrowser.layer.pipe(Layer.provideMerge(dependencies));
import { it } from "@effect/vitest";
import { expect, vi, afterEach } from "vite-plus/test";
import {
  ArdiaCli,
  ArdiaGone,
  ArdiaHost,
  desktopExecutable,
  DESKTOP_CLI_DIRECTORY,
  linuxDesktop,
} from "./ArdiaCli.ts";
import { ArdiaPage } from "./ServerBrowserPage.ts";
import { ArdiaStream } from "./ArdiaStream.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

it.effect(
  "uses the signed-in profile unattended, separates owners and rejects acting on a human tab",
  () =>
    Effect.gen(function* () {
      const cli = new ArdiaCli("unused", {}, ".");
      vi.spyOn(ArdiaHost.prototype, "acquire").mockResolvedValue(cli);
      vi.spyOn(cli, "hasTab").mockResolvedValue(true);
      vi.spyOn(cli, "profiles").mockResolvedValue([
        { id: "signed-in", name: "Personal", default: true },
      ]);
      let next = 0;
      const opened = vi.spyOn(cli, "open").mockImplementation(async () => ({
        session: String(++next),
        tabId: "tab-" + next,
        windowId: "window-" + next,
        targetId: "chrome-" + next,
        profile: "default",
      }));
      vi.spyOn(ArdiaPage.prototype, "dialog").mockResolvedValue(null);
      vi.spyOn(ArdiaPage.prototype, "blockBrowserUi").mockResolvedValue(undefined);
      vi.spyOn(ArdiaPage.prototype, "diagnostics").mockResolvedValue({
        consoleEntries: [],
        networkEntries: [],
      });
      const closed = vi.spyOn(cli, "close").mockResolvedValue(undefined);
      vi.spyOn(ArdiaPage.prototype, "send").mockResolvedValue({});
      vi.spyOn(ArdiaPage.prototype, "read").mockResolvedValue({
        url: "about:blank",
        title: "",
        loading: false,
        visibleText: "",
      });
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      const open = (session: string) =>
        broker.invoke<PreviewAutomationStatus>({
          scope: asSession(session),
          operation: "open",
          input: { open: false },
        });
      const first = yield* open("agent-a");
      const second = yield* open("agent-b");
      expect(first.tabId).not.toEqual(second.tabId);
      expect((yield* open("agent-a")).tabId).toBe(first.tabId);
      expect(opened.mock.calls).toEqual([["signed-in"], ["signed-in"]]);
      const human = yield* (yield* Manager.PreviewManager).open({
        threadId: scope.thread.threadId,
        runtime: "server",
      });
      for (const tabId of [second.tabId!, human.tabId]) {
        expect(
          yield* Effect.flip(
            broker.invoke<void>({
              scope,
              operation: "click",
              input: { selector: "button" },
              tabId,
            }),
          ),
        ).toMatchObject({ _tag: "PreviewAutomationControlInterruptedError" });
      }
      yield* broker.invoke({ scope, operation: "close", input: {}, tabId: first.tabId! });
      expect(closed.mock.calls).toEqual([["1"]]);
      vi.mocked(cli.hasTab).mockResolvedValueOnce(false);
      expect((yield* open("agent-b")).tabId).not.toEqual(second.tabId);
      const browser = yield* ServerBrowser.ServerBrowser;
      const report = yield* browser.profileReporter;
      yield* report({
        profiles: [{ id: "work", name: "Work", kind: "persistent" }],
        defaultProfileId: "work",
      });
      vi.mocked(cli.profiles).mockResolvedValue([
        { id: "signed-in", name: "Personal", default: true },
        { id: "existing", name: "Work", default: false },
      ]);
      const before = opened.mock.calls.length;
      yield* browser.clearProfile("work");
      expect(opened.mock.calls).toHaveLength(before);
      yield* open("agent-b");
      expect(opened).toHaveBeenLastCalledWith("existing");
      expect(yield* Effect.flip(open("agent-b"))).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
      });
    }).pipe(Effect.provide(layer)),
);

it.effect("a popup becomes the agent's tab with its opener, and a blocked one is reported", () =>
  Effect.gen(function* () {
    const cli = new ArdiaCli("unused", {}, ".");
    vi.spyOn(ArdiaHost.prototype, "acquire").mockResolvedValue(cli);
    vi.spyOn(cli, "profiles").mockResolvedValue([{ id: "main", name: "Main", default: true }]);
    vi.spyOn(cli, "hasTab").mockResolvedValue(true);
    vi.spyOn(cli, "open").mockResolvedValue({
      session: "opener",
      tabId: "tab",
      windowId: "window",
      targetId: "opener-target",
      profile: "main",
    });
    const url = "https://accounts.example.com/signin";
    const otherUrl = "https://accounts.example.com/second";
    const redirected = "https://accounts.example.com/redirected";
    let popupOpen = false;
    let targetId = "popup-target";
    let targetUrl = url;
    const targetLookups: (string | DOMException)[] = [];
    let failFollowUp = false;
    const clicking = Promise.withResolvers<void>();
    const discovered = Promise.withResolvers<void>();
    const activeTargets = () => (targetId === "siblings" ? ["one", "two"] : [targetId]);
    let popupPermission: PreviewAutomationStatus["popupPermission"];
    let question = false;
    const focus = vi.fn();
    const targetCreated = (id = targetId, initial = "") => ({
      method: "Target.targetCreated",
      params: { targetInfo: { targetId: id, openerId: "opener-target", url: initial } },
    });
    let events: unknown[] = [];
    // The browser announces the window a few reads after the page asked for it.
    let created = 0;
    vi.spyOn(cli, "browse").mockImplementation(async (session, args, input) => {
      if (args[0] === "tab") {
        expect(activeTargets()).toContain(args[1]);
        if (args[1] === "swept") discovered.resolve();
        return {};
      }
      if (args[0] === "click") {
        if (args[1] === "#plain") return {};
        if (args[1] === "#done") {
          popupOpen = false;
          throw new Error("Ardia detached the tab before it answered");
        }
        if (args[1] === "#sweep") {
          popupOpen = true;
          events = [{ method: "Page.windowOpen", params: { url } }, targetCreated()];
          clicking.resolve();
          await discovered.promise;
          return {};
        }
        if (args[1] === "#other") {
          popupOpen = true;
          events = [{ method: "Page.windowOpen", params: { url: otherUrl } }, targetCreated()];
          return {};
        }
        events = [{ method: "Page.windowOpen", params: { url } }];
        if (args[1] === "#blocked") return {};
        popupOpen = true;
        created = 3;
        return {};
      }
      if (args[0] === "dialog")
        return session !== "opener" && question
          ? { hasDialog: true, type: "confirm", message: "Proceed?" }
          : { hasDialog: false };
      if (args[0] !== "cdp") return {};
      if (args[1] === "Emulation.setFocusEmulationEnabled") {
        focus(targetId, question);
        if (question) throw new DOMException("Waiting for the dialog", "TimeoutError");
      }
      if (args[1] === "Page.handleJavaScriptDialog") question = false;
      if (args[1] === "events") {
        if (session !== "opener") return { sessionId: "devtools", events: [] };
        if (failFollowUp) {
          failFollowUp = false;
          throw new DOMException("Event read timed out", "TimeoutError");
        }
        if (created > 0 && --created === 0) events.push(targetCreated());
        const read = events;
        if (targetId === "delayed" && read.length === 2) failFollowUp = true;
        events = [];
        return { sessionId: "devtools", events: read };
      }
      if (args[1] === "Target.getTargets") {
        const address = popupOpen ? (targetLookups.shift() ?? targetUrl) : targetUrl;
        if (address instanceof DOMException) throw address;
        return {
          result: {
            targetInfos: [
              { targetId: "opener-target", type: "page", url: "https://app.example.com/" },
              ...(popupOpen
                ? activeTargets().map((id) => ({
                    targetId: id,
                    type: "page",
                    url: address,
                    openerId: "opener-target",
                  }))
                : []),
            ],
          },
        };
      }
      if (args[1] === "Page.getNavigationHistory")
        return { result: { currentIndex: 0, entries: [{}] } };
      if (args[1] === "Runtime.evaluate" && input?.includes("location.href"))
        return {
          result: {
            result: {
              value: {
                url: session === "opener" ? "https://app.example.com/" : targetUrl,
                ...(session !== "opener" && popupPermission ? { popupPermission } : {}),
                title: "",
                loading: false,
                visibleText: "",
              },
            },
          },
        };
      return { result: args[1] === "Runtime.evaluate" ? { result: {} } : {} };
    });
    vi.spyOn(cli, "command").mockResolvedValue({ location: { isDefault: false } });
    vi.spyOn(cli, "tabIds").mockResolvedValue(new Set(["tab"]));
    const broker = yield* Broker.PreviewAutomationBroker;
    yield* Effect.yieldNow;
    const { tabId } = yield* broker.invoke<PreviewAutomationStatus>({
      scope,
      operation: "open",
      input: { open: false },
    });
    const click = (selector: string, target: string) =>
      broker.invoke<{ popups?: ReadonlyArray<{ tabId: string; url: string }> }>({
        scope,
        operation: "click",
        input: { selector },
        tabId: target,
      });
    const readOpener = () =>
      broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId: tabId!,
        operation: "status",
        input: {},
      });
    const [{ popups, ...rest }, during] = yield* Effect.all(
      [click("#sign-in", tabId!), readOpener()],
      {
        concurrency: 2,
      },
    );
    expect(rest).toEqual({});
    expect(during).not.toHaveProperty("blockedPopups");
    expect(popups).toEqual([{ tabId: expect.any(String), url }]);
    const popup = popups![0]!.tabId;
    popupPermission = { name: "notifications", state: "notGranted" };
    const status = yield* readOpener();
    expect(status.tabs).toContainEqual(
      expect.objectContaining({
        tabId: popup,
        openerTabId: tabId,
        ownedByCaller: true,
        popupPermission,
      }),
    );
    expect(status.popupPermission).toBeUndefined();
    popupPermission = undefined;
    question = true;
    const pending = yield* readOpener();
    expect(pending.tabs?.find((tab) => tab.tabId === popup)?.dialogPending).toBe(true);
    // Ardia cannot start streaming while the renderer waits for this very viewer to answer.
    const started = Promise.withResolvers<void>();
    const watch = vi.spyOn(ArdiaStream.prototype, "watch").mockImplementation(async (active) => {
      if (active) started.resolve();
    });
    const browser = yield* ServerBrowser.ServerBrowser;
    yield* Effect.gen(function* () {
      const viewer = yield* browser.attachViewer({
        threadId: scope.thread.threadId,
        tabId: popup,
        canOperate: true,
        maxWidth: 480,
        maxHeight: 360,
        quality: 80,
      });
      expect(watch).not.toHaveBeenCalledWith(true);
      yield* viewer.input({ type: "takeControl" });
      yield* viewer.input({ type: "dialog", accept: false });
      yield* Effect.promise(() => started.promise);
      expect(question).toBe(false);
    }).pipe(Effect.scoped);
    expect(yield* click("#done", popup)).toEqual({ tabClosed: true });
    expect(yield* click("#blocked", tabId!)).toEqual({ blockedPopups: [url] });
    // The target arrives after the action returned, already showing a modal dialog.
    targetId = "late";
    targetUrl = redirected;
    popupOpen = question = true;
    events = [targetCreated(targetId, url)];
    const late = yield* readOpener();
    const lateTab = late.tabs?.find((item) => item.dialogPending)?.tabId;
    expect(late).not.toHaveProperty("blockedPopups");
    expect(lateTab).toBeDefined();
    expect(focus).not.toHaveBeenCalledWith("late", true);
    const watchOpener = (active = false) =>
      browser.attachViewer({
        threadId: scope.thread.threadId,
        tabId: tabId!,
        canOperate: active,
        paused: !active,
        maxWidth: 480,
        maxHeight: 360,
        quality: 80,
      });
    const openerControl = Effect.gen(function* () {
      const viewer = yield* watchOpener();
      return (yield* Queue.takeAll(viewer.output)).find((item) => item._tag === "control");
    }).pipe(Effect.scoped);
    const state = yield* openerControl;
    expect(state?.popup).toEqual({ tabId: lateTab, dialogPending: true });
    expect(state).not.toHaveProperty("popupBlocked");
    yield* broker.invoke({ scope, tabId: lateTab!, operation: "dialog", input: { accept: false } });
    expect(focus).toHaveBeenCalledWith("late", false);
    expect(yield* click("#done", lateTab!)).toEqual({ tabClosed: true });
    targetId = "callback";
    targetUrl = url;
    vi.spyOn(cli, "adopt").mockRejectedValueOnce(new ArdiaGone({ message: "Window closed" }));
    expect(yield* click("#callback", tabId!)).toEqual({});
    expect(yield* click("#plain", tabId!)).not.toHaveProperty("popups");
    // Reporting a failed attempt must not let its delayed target hide the next failure.
    targetId = "delayed";
    expect(yield* click("#blocked", tabId!)).toEqual({ blockedPopups: [url] });
    targetLookups.push(new DOMException("Target lookup timed out", "TimeoutError"), "");
    const { popups: delayed, ...other } = yield* click("#other", tabId!);
    expect(delayed).toEqual([{ tabId: expect.any(String), url }]);
    expect(other).toEqual({ blockedPopups: [otherUrl] });
    expect((yield* readOpener()).blockedPopups).toEqual([otherUrl]);
    expect((yield* openerControl)?.popupBlocked).toBe(true);
    expect(yield* click("#done", delayed![0]!.tabId)).toEqual({ tabClosed: true });
    // The sweep discovers the late target before the click hands back its event buffer.
    targetId = "swept";
    targetUrl = otherUrl;
    const inFlight = yield* click("#sweep", tabId!).pipe(Effect.forkChild);
    yield* Effect.promise(() => clicking.promise);
    yield* TestClock.adjust("2 seconds");
    const swept = yield* Fiber.join(inFlight);
    expect(swept).toEqual({
      popups: [{ tabId: expect.any(String), url: otherUrl }],
      blockedPopups: [url],
    });
    expect(yield* click("#done", swept.popups![0]!.tabId)).toEqual({ tabClosed: true });
    targetId = "retry";
    targetUrl = url;
    const retry = yield* click("#sign-in", tabId!);
    expect(retry).toEqual({ popups: [{ tabId: expect.any(String), url }] });
    expect(yield* readOpener()).not.toHaveProperty("blockedPopups");
    expect(yield* openerControl).not.toHaveProperty("popupBlocked");
    expect(yield* click("#done", retry.popups![0]!.tabId)).toEqual({ tabClosed: true });
    // A site may wait for a server response before trying to open a second window.
    yield* Effect.gen(function* () {
      const viewer = yield* watchOpener();
      events = [{ method: "Page.windowOpen", params: { url: otherUrl } }];
      const joining = yield* watchOpener(true);
      yield* Queue.takeAll(viewer.output);
      yield* Queue.takeAll(joining.output);
      yield* TestClock.adjust("2 seconds");
      expect(yield* Queue.take(viewer.output)).toMatchObject({
        _tag: "control",
        popupBlocked: true,
      });
      expect(yield* Queue.take(joining.output)).toMatchObject({
        _tag: "control",
        popupBlocked: true,
      });
    }).pipe(Effect.scoped);
    expect(yield* click("#plain", tabId!)).toEqual({ blockedPopups: [otherUrl] });
    popupOpen = true;
    // Two late siblings resolve their own requests while a new blocked request stays visible.
    targetId = "siblings";
    targetUrl = url;
    const request = { method: "Page.windowOpen", params: { url } };
    events = [request, request];
    expect((yield* readOpener()).blockedPopups).toEqual([url, url]);
    events = [request, targetCreated("one"), targetCreated("two")];
    const siblings = yield* readOpener();
    expect(siblings.tabs?.filter((item) => item.openerTabId === tabId)).toHaveLength(2);
    expect(siblings.blockedPopups).toEqual([url]);
  }).pipe(Effect.provide(layer)),
);

it("observes the first popup permission before the page can start a hidden prompt", async () => {
  const cli = new ArdiaCli("unused", {}, ".");
  const popup = new ArdiaPage(cli, {
    session: "popup",
    tabId: null,
    windowId: "window",
    targetId: "child",
    profile: "default",
  });
  let init = "";
  const navigate = vi.fn();
  const initial = {};
  const open = vi.fn();
  const nativeRequest = vi.fn(async () => "granted");
  const context = NodeVM.createContext({
    Navigator: { prototype: {} },
    navigator: {
      userActivation: { isActive: true },
      permissions: { query: async () => ({ state: "prompt" }) },
    },
    document: { baseURI: "https://example.com/" },
    location: { href: "about:blank" },
    URL,
    open,
    Notification: { requestPermission: nativeRequest },
  });
  NodeVM.runInContext("window = globalThis", context);
  const child = {
    document: initial,
    location: { href: "about:blank", replace: navigate },
    opener: context.window,
    setTimeout: vi.fn(),
    clearTimeout: vi.fn(),
  };
  open.mockReturnValue(child);
  vi.spyOn(cli, "browse").mockImplementation(async (_session, args, input) => {
    if (args[0] === "addinitscript") init = input!;
    return {};
  });
  vi.spyOn(popup, "evaluate").mockImplementation(async (source) =>
    NodeVM.runInContext(source, context),
  );
  await popup.blockBrowserUi();
  expect(
    NodeVM.runInContext(
      'window.open(new URL("/login", document.baseURI), "signin", "noopener=no, noreferrer=0")',
      context,
    ),
  ).toBe(child);
  expect(open).toHaveBeenLastCalledWith("", "signin", "noopener=no, noreferrer=0");
  expect(navigate).not.toHaveBeenCalled();
  context.document = initial;
  await popup.startPopup();
  expect(navigate).toHaveBeenCalledExactlyOnceWith("https://example.com/login");
  NodeVM.runInContext(init, context);
  NodeVM.runInContext('window.open("/again", "signin")', context);
  expect(open).toHaveBeenLastCalledWith("/again", "signin");
  context.document = {};
  context.location.href = "https://example.com/login";
  NodeVM.runInContext(init, context);
  await expect(context.Notification.requestPermission()).resolves.toBe("default");
  expect(nativeRequest).not.toHaveBeenCalled();
  expect(context.document[Symbol.for("iglo.popupPermission")]).toEqual({
    state: "notGranted",
    name: "notifications",
  });
  const frame = context.document;
  context.document = {
    defaultView: { length: 2 },
    querySelectorAll: () => [{ contentDocument: null }, { contentDocument: frame }],
  };
  NodeVM.runInContext(init, context);
  expect(context.document[Symbol.for("iglo.popupPermission")]).toEqual({
    state: "notGranted",
    name: "notifications",
  });
  NodeVM.runInContext('window.open("/other", "_blank", "noopener")', context);
  expect(open).toHaveBeenLastCalledWith("/other", "_blank", "noopener");
  NodeVM.runInContext('window.open("/other", "_blank", "noopener=no,noreferrer=1")', context);
  expect(open).toHaveBeenLastCalledWith("/other", "_blank", "noopener=no,noreferrer=1");
});

it.effect("an answer naming one dialog never reaches the dialog that replaced it", () =>
  Effect.gen(function* () {
    const cli = new ArdiaCli("unused", {}, ".");
    vi.spyOn(ArdiaHost.prototype, "acquire").mockResolvedValue(cli);
    vi.spyOn(cli, "profiles").mockResolvedValue([{ id: "main", name: "Main", default: true }]);
    vi.spyOn(cli, "hasTab").mockResolvedValue(true);
    vi.spyOn(cli, "open").mockResolvedValue({
      session: "1",
      tabId: "tab",
      windowId: "window",
      targetId: "target",
      profile: "main",
    });
    vi.spyOn(ArdiaPage.prototype, "blockBrowserUi").mockResolvedValue(undefined);
    vi.spyOn(ArdiaPage.prototype, "diagnostics").mockResolvedValue({
      consoleEntries: [],
      networkEntries: [],
    });
    vi.spyOn(ArdiaPage.prototype, "read").mockResolvedValue({
      url: "about:blank",
      title: "",
      loading: false,
      visibleText: "",
    });
    const dialog = vi.spyOn(ArdiaPage.prototype, "dialog").mockResolvedValue(null);
    const send = vi.spyOn(ArdiaPage.prototype, "send").mockResolvedValue({});
    const answers = () =>
      send.mock.calls.filter(([method]) => method === "Page.handleJavaScriptDialog").length;
    const broker = yield* Broker.PreviewAutomationBroker;
    yield* Effect.yieldNow;
    const { tabId } = yield* broker.invoke<PreviewAutomationStatus>({
      scope,
      operation: "open",
      input: { open: false },
    });
    const invoke = (operation: "status" | "dialog", input: object) =>
      broker.invoke<PreviewAutomationStatus>({ scope, operation, input, tabId: tabId! });

    // The page asks the same question again as soon as it is answered.
    dialog.mockResolvedValue({ type: "confirm", message: "Delete it?", defaultValue: "" });
    const first = (yield* invoke("status", {})).dialog!.dialogId;
    const second = (yield* invoke("dialog", { accept: true, dialogId: first })).dialog!.dialogId;
    expect(first).toBeTypeOf("string");
    expect(second).not.toBe(first);
    expect(answers()).toBe(1);

    yield* Effect.flip(invoke("dialog", { accept: true, dialogId: first }));
    expect(answers()).toBe(1);
    yield* invoke("dialog", { accept: true, dialogId: second });
    expect(answers()).toBe(2);
  }).pipe(Effect.provide(layer)),
);

it.effect("reports disabled control in Settings and preview tools without a tab", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const executable = directory + "/ardia";
    yield* fs.writeFileString(
      executable,
      `#!/usr/bin/env bun
if(process.argv.includes("browse")){
  console.log(JSON.stringify({success:false,data:null,error:"hello failed: Control is off."}));
}else{
  console.error("ardia: Ardia isn't running (hello failed: Control is off.)");
}
process.exit(1);
`,
      { mode: 0o700 },
    );
    const cli = new ArdiaCli(
      executable,
      { PATH: (yield* HostProcess.Environment).PATH },
      directory,
    );
    vi.spyOn(ArdiaHost.prototype, "acquire").mockResolvedValue(cli);
    vi.spyOn(ArdiaHost.prototype, "isManaged").mockResolvedValue(false);
    const browser = yield* ServerBrowser.ServerBrowser;
    const hostname = NodeOS.hostname();
    const message =
      "Ardia control is off on " +
      hostname +
      ": Ardia → Settings → Plugins → Command Line → turn Control on";
    expect(yield* browser.controlOffHost!).toBe(hostname);
    yield* Effect.promise(() => expect(cli.browse("test", ["snapshot"])).rejects.toThrow(message));
    const broker = yield* Broker.PreviewAutomationBroker;
    yield* Effect.yieldNow;
    for (const operation of ["status", "open"] as const) {
      const error = yield* Effect.flip(
        broker.invoke<PreviewAutomationStatus>({ scope, operation, input: {} }),
      );
      expect(error.message).toContain(message);
    }
    const saved = yield* (yield* Manager.PreviewManager).open({
      threadId: scope.thread.threadId,
      runtime: "server",
    });
    const restored = yield* Effect.flip(
      broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "snapshot",
        tabId: saved.tabId,
        input: {},
      }),
    );
    expect(restored.message).toContain(message);
    vi.spyOn(cli, "profiles").mockResolvedValue([{ id: "main", name: "Main", default: true }]);
    expect(yield* browser.controlOffHost!).toBeNull();
  }).pipe(Effect.provide(layer)),
);

it.effect("shares a window across parallel opens and restarts, closing only owned tabs", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    let failClose = false;
    let failDiscovery = false;
    let created = 0;
    let serial = 0;
    const tabs = new Map<string, string>();
    const popups = new Map<string, string | undefined>();
    const add = () => {
      const id = "tab-" + ++serial;
      tabs.set(id, "about:blank");
      return id;
    };
    const connect = () => {
      const cli = new ArdiaCli("unused", {}, directory);
      vi.spyOn(cli, "command").mockImplementation(async (args) => {
        switch (args[1]) {
          case "windows":
            return [
              {
                id: "shared",
                profile: "main",
                tabs: [...tabs].map(([id, url]) => ({ id, url, profile: "main" })),
              },
            ];
          case "windows.create":
            created++;
            return { id: "shared", activeTab: add(), profile: "main" };
          case "new_tab":
            expect(JSON.parse(args[3] ?? "")).toMatchObject({
              window: "shared",
              background: true,
            });
            return { window: "shared", tab: add() };
          case "devtools.attach":
            return { targetId: "pinned-" + args[3] };
          case "close":
            if (failClose) throw new Error("Control socket closed");
            tabs.delete(args[2] ?? "");
            expect(tabs.size).toBeGreaterThan(0);
            return {};
          default:
            throw new Error("Unexpected " + args[1]);
        }
      });
      vi.spyOn(cli, "browse").mockImplementation(async (_, args, input) => {
        if (args[1] === "Target.closeTarget") {
          if (failClose) throw new Error("Control socket closed");
          popups.delete(JSON.parse(input ?? "").targetId);
        }
        if (args[1] !== "Target.getTargets") return { targetId: args[1] };
        if (failDiscovery) throw new Error("Control socket closed");
        const pages = [...tabs.keys()].map((id) => ({ targetId: "pinned-tab=" + id }));
        const windows = [...popups].map(([targetId, openerId]) => ({ targetId, openerId }));
        const targetInfos = [...pages, ...windows].map((info) => ({ type: "page", ...info }));
        return { result: { targetInfos } };
      });
      return cli;
    };
    const first = connect();
    const targets = yield* Effect.forEach(
      [0, 1, 2, 3, 4],
      () => Effect.promise(() => first.open("main")),
      { concurrency: 5 },
    );
    expect(tabs.size).toBe(5);
    expect(targets.map((t) => t.targetId)).toEqual(targets.map((t) => "pinned-tab=" + t.tabId));
    yield* Effect.forEach(targets, (t) => Effect.promise(() => first.close(t.session)), {
      concurrency: 5,
    });
    expect([...tabs.values()]).toEqual(["about:blank"]);
    const failed = yield* Effect.promise(() => first.open("main"));
    failClose = true;
    yield* Effect.promise(() =>
      expect(first.close(failed.session)).rejects.toThrow("Control socket closed"),
    );
    failClose = false;
    yield* Effect.promise(() => first.windows.retry());
    expect(tabs.has(failed.tabId)).toBe(false);
    const stale = yield* Effect.promise(() => first.open("main"));
    popups.set("adopted", undefined);
    yield* Effect.promise(() => first.adopt("adopted", stale));
    popups.set("not adopted yet", stale.targetId);
    popups.set("human popup", "human target");
    yield* Effect.promise(() => first.windows.retire());
    tabs.set("human", "https://example.org/");
    const interrupted = connect();
    // Closing the opener now would lose the only link to the popup nobody adopted.
    failDiscovery = true;
    yield* Effect.promise(() => interrupted.windows.retry());
    expect(tabs.has(stale.tabId)).toBe(true);
    const current = yield* Effect.promise(() => interrupted.open("main"));
    popups.set("current", current.targetId);
    const popup = yield* Effect.promise(() => interrupted.adopt("current", current));
    failDiscovery = false;
    yield* Effect.promise(() => interrupted.windows.retry());
    expect([...popups.keys()]).toEqual(["human popup", "current"]);
    failClose = true;
    yield* Effect.promise(() =>
      expect(interrupted.close(popup.session)).rejects.toThrow("Control socket closed"),
    );
    yield* Effect.promise(() => interrupted.windows.retire());
    failClose = false;
    const restarted = connect();
    const fresh = yield* Effect.promise(() => restarted.open("main"));
    expect(tabs.has(stale.tabId)).toBe(false);
    expect([...popups.keys()]).toEqual(["human popup"]);
    expect(created).toBe(1);
    expect([...tabs.keys()]).toEqual(["human", fresh.tabId]);
    yield* Effect.promise(() => restarted.close(fresh.session));
    expect([...tabs.keys()]).toEqual(["human"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("stops a navigation that never commits and frees the Ardia session by the deadline", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const executable = directory + "/ardia";
    // Chromium answers Page.navigate only at commit, and a blackholed host never commits.
    yield* fs.writeFileString(
      executable,
      `#!/usr/bin/env bun
const fs = require("node:fs");
const method = process.argv[process.argv.indexOf("cdp") + 1];
if (process.argv.includes("cdp")) fs.appendFileSync(${JSON.stringify(directory + "/calls")}, method + " " + process.pid + "\\n");
if (method === "Page.navigate") setInterval(() => {}, 1000);
else console.log(JSON.stringify({ success: true, data: { result: {} }, error: null }));
`,
      { mode: 0o700 },
    );
    const page = new ArdiaPage(
      new ArdiaCli(executable, { PATH: (yield* HostProcess.Environment).PATH }, directory),
      {
        session: "session",
        tabId: "tab",
        windowId: "window",
        targetId: "target",
        profile: "default",
      },
    );
    // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- ArdiaPage deadlines use the performance clock.
    const deadline = performance.now() + 1000;
    const error = yield* Effect.promise(() =>
      page.navigate("http://10.255.255.1/", "load", deadline).catch((cause) => cause),
    );
    expect(error).toMatchObject({ tag: "PreviewAutomationTimeoutError" });
    const calls = (yield* fs.readFileString(directory + "/calls")).trim().split("\n");
    expect(calls.map((line) => line.split(" ")[0])).toEqual(["Page.navigate", "Page.stopLoading"]);
    const navigator = Number(calls[0]!.split(" ")[1]);
    expect(() => process.kill(navigator, 0)).toThrow();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("never clicks or types into a noneditable target", async () => {
  const cli = new ArdiaCli("unused", {}, ".");
  const browse = vi.spyOn(cli, "browse").mockResolvedValue({ editable: false });
  const page = new ArdiaPage(cli, {
    session: "session",
    tabId: "tab",
    windowId: "window",
    targetId: "target",
    profile: "default",
  });
  await expect(
    page.operate(
      { operation: "type", input: { locator: "aria-ref=e3", text: "secret" } } as Parameters<
        typeof page.operate
      >[0],
      Infinity,
    ),
  ).rejects.toMatchObject({ tag: "PreviewAutomationTargetNotEditableError" });
  expect(browse.mock.calls).toEqual([["session", ["is", "editable", "@e3"]]]);
});

it("checks that the focused input retained the requested edit and releases its handle", async () => {
  const page = new ArdiaPage(new ArdiaCli("unused", {}, "."), {
    session: "session",
    tabId: "tab",
    windowId: "window",
    targetId: "target",
    profile: "default",
  });
  const field = {
    value: "old",
    selectionStart: 1,
    selectionEnd: 2,
    isConnected: true,
    matches: (selector: string) => selector === "input,textarea" || selector === "#box",
  };
  vi.spyOn(page, "browse").mockResolvedValue({ editable: true });
  let verify: ((text: string, clear: boolean) => boolean) | null;
  let next = "old";
  const send = vi.spyOn(page, "send").mockImplementation(async (method, params) => {
    switch (method) {
      case "Runtime.evaluate":
        verify = NodeVM.runInNewContext(String(params?.expression), {
          document: { activeElement: field },
          CSS: { supports: () => true },
        });
        return { result: verify ? { objectId: "edit" } : { value: null } };
      case "Input.insertText":
        field.value = next;
        return {};
      case "Runtime.callFunctionOn":
        return { result: { value: verify?.("Ardia", false) } };
      case "Runtime.releaseObject":
        return {};
      default:
        throw new Error(method);
    }
  });
  const type = (selector = "#box") =>
    page.operate(
      {
        operation: "type",
        input: { selector, text: "Ardia" },
      } as Parameters<typeof page.operate>[0],
      Infinity,
    );
  await expect(type("#elsewhere")).rejects.toMatchObject({
    tag: "PreviewAutomationTargetNotEditableError",
  });
  expect(send).toHaveBeenCalledTimes(1);
  for (next of ["old", "", "Rejected"]) {
    field.value = "old";
    await expect(type()).rejects.toMatchObject({ tag: "PreviewAutomationExecutionError" });
    expect(send).toHaveBeenLastCalledWith("Runtime.releaseObject", { objectId: "edit" });
  }
  field.value = "old";
  next = "oArdiad";
  await type();
});

it.effect("pins the desktop CLI across restarts and only replaces a broken pin during setup", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const plugin = path.join(root, ".local/bin/ardia");
    yield* fs.makeDirectory(path.dirname(plugin), { recursive: true });
    const install = (version: string) =>
      fs.writeFileString(plugin, "#!/bin/sh\necho ardia " + version + "\n", { mode: 0o700 });
    yield* install("0.9.0");
    const create = () =>
      new ArdiaHost(path.join(root, "state"), "setup", "darwin", { HOME: root }, root);
    const host = create();
    yield* Effect.promise(() => expect(host.acquire()).rejects.toThrow("browser setup"));
    const fallback = path.join(root, "tools", DESKTOP_CLI_DIRECTORY, "bin", "ardia");
    yield* fs.makeDirectory(path.dirname(fallback), { recursive: true });
    yield* install("0.11.0");
    yield* fs.copyFile(plugin, fallback);
    expect((yield* Effect.promise(() => create().acquire())).executable).toBe(
      yield* fs.realPath(plugin),
    );
    yield* fs.remove(path.join(root, "tools", "ardia-desktop"));
    yield* install("0.9.0");
    expect((yield* Effect.promise(() => host.acquire())).executable).toBe(
      yield* fs.realPath(fallback),
    );
    const linux = () =>
      new ArdiaHost(
        path.join(root, "state"),
        "setup",
        "linux",
        { HOME: root, DISPLAY: ":0", PATH: "/usr/bin" },
        root,
      );
    yield* fs.writeFileString(plugin, "#!/bin/sh\necho Chromium 159.0.8154.58\n");
    expect((yield* Effect.promise(() => linux().acquire())).executable).toBe(
      yield* fs.realPath(fallback),
    );
    yield* install("0.11.0");
    const canonical = yield* fs.realPath(fallback);
    expect((yield* Effect.promise(() => create().acquire())).executable).toBe(canonical);
    expect((yield* Effect.promise(() => linux().acquire())).executable).toBe(canonical);
    yield* fs.remove(fallback);
    yield* Effect.promise(() => expect(linux().acquire()).rejects.toThrow("Ardia will ask once"));
    const first = plugin + "-first";
    yield* fs.rename(plugin, first);
    yield* fs.symlink(first, plugin);
    const pinned = yield* fs.realPath(first);
    expect(yield* Effect.promise(() => desktopExecutable(root, { HOME: root }, true))).toBe(pinned);
    yield* fs.remove(plugin);
    yield* install("0.12.0");
    expect((yield* Effect.promise(() => create().acquire())).executable).toBe(pinned);
    expect((yield* Effect.promise(() => linux().acquire())).executable).toBe(pinned);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "uses the local Linux seat even from SSH and ignores forwarded displays and other users",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const run = yield* fs.makeTempDirectoryScoped();
      const session = path.join(run, "systemd/sessions/3");
      yield* fs.makeDirectory(path.dirname(session), { recursive: true });
      yield* fs.makeDirectory(path.join(run, "systemd/users"));
      yield* fs.writeFileString(path.join(run, "systemd/users/1000"), "SESSIONS=1 3\n");
      const check = () =>
        Effect.promise(() => linuxDesktop({ DISPLAY: "localhost:10.0" }, 1000, run));
      expect(yield* check()).toBe(false);
      for (const [uid, remote, type, expected] of [
        [1001, 0, "wayland", false],
        [1000, 1, "x11", false],
        [1000, 0, "tty", false],
        [1000, 0, "x11", true],
        [1000, 0, "wayland", true],
      ] as const) {
        yield* fs.writeFileString(
          session,
          "UID=" + uid + "\nREMOTE=" + remote + "\nTYPE=" + type + "\n",
        );
        expect(yield* check()).toBe(expected);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);
