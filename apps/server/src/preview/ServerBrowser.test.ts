import * as NodeVM from "node:vm";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PreviewAutomationStatus } from "@t3tools/contracts/previewAutomation";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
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
  ArdiaHost,
  desktopExecutable,
  DESKTOP_CLI_DIRECTORY,
  linuxDesktop,
} from "./ArdiaCli.ts";
import { ArdiaPage } from "./ServerBrowserPage.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

function mockArdia() {
  const cli = new ArdiaCli("unused", {}, ".");
  vi.spyOn(ArdiaHost.prototype, "acquire").mockResolvedValue(cli);
  vi.spyOn(cli, "hasTab").mockResolvedValue(true);
  vi.spyOn(cli, "profiles").mockResolvedValue([
    { id: "signed-in", name: "Personal", default: true },
  ]);
  let next = 0;
  const opened = vi.spyOn(cli, "open").mockImplementation(async (profile) => ({
    session: String(++next),
    tabId: "tab-" + next,
    windowId: "window-" + next,
    targetId: "chrome-" + next,
    profile,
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

  return { cli, opened, closed };
}

it.effect(
  "shares one native login across threads and admits only one simultaneous reservation",
  () =>
    Effect.gen(function* () {
      const { cli, opened } = mockArdia();
      vi.mocked(cli.profiles).mockResolvedValue([
        { id: "signed-in", name: "Personal", default: true },
        { id: "other", name: "Work", default: false },
      ]);
      const manager = yield* Manager.PreviewManager;
      const broker = yield* Broker.PreviewAutomationBroker;
      const browser = yield* ServerBrowser.ServerBrowser;
      const a = scope.thread.threadId,
        b = ThreadId.make("unrelated");
      const open = (threadId: ThreadId, exclusive: boolean, ardiaProfileId?: string) =>
        broker.invoke<PreviewAutomationStatus>({
          scope: { ...scope, thread: { ...scope.thread, threadId } },
          operation: "open",
          input: { open: false, exclusive, ...(ardiaProfileId ? { ardiaProfileId } : {}) },
        });
      expect(yield* manager.profiles).toHaveLength(2);
      yield* Effect.yieldNow;
      const first = yield* open(a, false);
      const second = yield* manager.open({
        threadId: b,
        runtime: "server",
        ardiaProfileId: "signed-in",
      });
      expect(second.ardiaProfile).toEqual({
        id: "signed-in",
        name: "Personal",
        shared: true,
        exclusive: false,
      });
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect(status.tabs).toMatchObject([{ tabId: first.tabId, ardiaProfile: { shared: true } }]);
      expect(JSON.stringify(status)).not.toContain(b);
      expect((yield* Effect.flip(open(a, true))).message).toContain("Another thread");
      yield* manager.close({ threadId: b, tabId: second.tabId });
      expect((yield* manager.list({ threadId: a })).sessions[0]?.ardiaProfile?.shared).toBe(false);
      yield* manager.close({ threadId: a });
      const before = opened.mock.calls.length;
      const race = yield* Effect.all(
        [Effect.result(open(a, true)), Effect.result(open(b, true, "signed-in"))],
        { concurrency: 2 },
      );
      expect(race.filter((r) => r._tag === "Success")).toHaveLength(1);
      expect(opened.mock.calls).toHaveLength(before + 1);
      const winner = race[0]._tag === "Success" ? a : b;
      const loser = winner === a ? b : a;
      const blocked = yield* Effect.flip(manager.open({ threadId: loser, runtime: "server" }));
      expect(blocked.message).toContain("choose another existing profile");
      expect(blocked.message).not.toContain(winner);
      expect((yield* Effect.flip(browser.clearProfile("default")))._tag).toBe(
        "PreviewClearProfileError",
      );
      expect((yield* open(loser, true, "other")).tabs?.[0]?.ardiaProfile).toMatchObject({
        name: "Work",
        exclusive: true,
      });
      yield* manager.close({ threadId: loser });
      expect((yield* Effect.flip(open(loser, false))).message).toContain("Another thread");
      yield* manager.close({ threadId: winner });
      expect((yield* Effect.flip(open(loser, true, "missing"))).message).toContain("unavailable");
      expect((yield* open(loser, true)).tabs?.[0]?.ardiaProfile?.id).toBe("signed-in");
      vi.mocked(cli.hasTab).mockResolvedValueOnce(false);
      yield* broker.invoke({
        scope: { ...scope, thread: { ...scope.thread, threadId: loser } },
        operation: "status",
        input: {},
      });
      expect((yield* open(winner, true)).tabs?.[0]?.ardiaProfile?.exclusive).toBe(true);
    }).pipe(Effect.provide(layer)),
);

it.effect("cancelling during profile lookup prevents a late launch through the event mirror", () =>
  Effect.gen(function* () {
    const { cli, opened } = mockArdia();
    const lookup = Promise.withResolvers<Awaited<ReturnType<ArdiaCli["profiles"]>>>();
    const started = Promise.withResolvers<void>();
    vi.mocked(cli.profiles).mockImplementationOnce(() => {
      started.resolve();
      return lookup.promise;
    });
    const manager = yield* Manager.PreviewManager;
    const broker = yield* Broker.PreviewAutomationBroker;
    const events = yield* manager.subscribeEvents;
    const opening = yield* Effect.forkChild(
      broker.invoke({ scope, operation: "open", input: { exclusive: true } }),
    );
    yield* Effect.promise(() => started.promise);
    yield* Fiber.interrupt(opening);
    lookup.resolve([{ id: "signed-in", name: "Personal", default: true }]);
    expect((yield* PubSub.take(events)).type).toBe("opened");
    expect((yield* PubSub.take(events)).type).toBe("closed");
    yield* broker.invoke({
      scope: { ...scope, thread: { ...scope.thread, threadId: ThreadId.make("next") } },
      operation: "open",
      input: { exclusive: true },
    });
    expect(opened).toHaveBeenCalledOnce();
  }).pipe(Effect.provide(layer)),
);

it.effect("cancelling an agent open releases the pending reservation and closes its late tab", () =>
  Effect.gen(function* () {
    const { opened, closed } = mockArdia();
    const pending = Promise.withResolvers<Awaited<ReturnType<ArdiaCli["open"]>>>();
    const started = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    opened.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    closed.mockImplementationOnce(async () => finished.resolve());
    const manager = yield* Manager.PreviewManager;
    const broker = yield* Broker.PreviewAutomationBroker;
    const events = yield* manager.subscribeEvents;
    const opening = yield* Effect.forkChild(
      broker.invoke({ scope, operation: "open", input: { exclusive: true } }),
    );
    yield* Effect.promise(() => started.promise);
    expect((yield* PubSub.take(events)).type).toBe("opened");
    yield* Fiber.interrupt(opening);
    expect((yield* PubSub.take(events)).type).toBe("closed");
    const second = yield* manager.open({
      threadId: ThreadId.make("next"),
      runtime: "server",
      exclusive: true,
    });
    pending.resolve({
      session: "late",
      tabId: "late",
      targetId: "late",
      windowId: "window",
      profile: "signed-in",
    });
    yield* Effect.promise(() => finished.promise);
    expect(closed).toHaveBeenCalledWith("late");
    expect(second.ardiaProfile?.exclusive).toBe(true);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "uses the signed-in profile unattended, separates owners and rejects acting on a human tab",
  () =>
    Effect.gen(function* () {
      const { cli, opened, closed } = mockArdia();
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
    let popupOpen = false;
    let events: unknown[] = [];
    // The browser announces the window a few reads after the page asked for it.
    let created = 0;
    vi.spyOn(cli, "browse").mockImplementation(async (session, args, input) => {
      if (args[0] === "tab") {
        expect(args).toEqual(["tab", "popup-target"]);
        return {};
      }
      if (args[0] === "click") {
        if (args[1] === "#done") {
          popupOpen = false;
          throw new Error("Ardia detached the tab before it answered");
        }
        events = [{ method: "Page.windowOpen", params: { url } }];
        if (args[1] === "#blocked") return {};
        popupOpen = true;
        created = 3;
        return {};
      }
      if (args[0] === "dialog") return { hasDialog: false };
      if (args[0] !== "cdp") return {};
      if (args[1] === "events") {
        if (session !== "opener") return { sessionId: "devtools", events: [] };
        if (created > 0 && --created === 0)
          events.push({
            method: "Target.targetCreated",
            params: { targetInfo: { targetId: "popup-target", openerId: "opener-target" } },
          });
        const read = events;
        events = [];
        return { sessionId: "devtools", events: read };
      }
      if (args[1] === "Target.getTargets")
        return {
          result: {
            targetInfos: [
              { targetId: "opener-target", type: "page", url: "https://app.example.com/" },
              ...(popupOpen
                ? [{ targetId: "popup-target", type: "page", url, openerId: "opener-target" }]
                : []),
            ],
          },
        };
      if (args[1] === "Page.getNavigationHistory")
        return { result: { currentIndex: 0, entries: [{}] } };
      if (args[1] === "Runtime.evaluate" && input?.includes("location.href"))
        return {
          result: {
            result: {
              value: {
                url: session === "opener" ? "https://app.example.com/" : url,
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
    vi.spyOn(cli, "tabProfiles").mockResolvedValue(new Map([["tab", "main"]]));
    const broker = yield* Broker.PreviewAutomationBroker;
    yield* Effect.yieldNow;
    const { tabId } = yield* broker.invoke<PreviewAutomationStatus>({
      scope,
      operation: "open",
      input: { open: false, exclusive: true },
    });
    const click = (selector: string, target: string) =>
      broker.invoke<{ popups?: ReadonlyArray<{ tabId: string; url: string }> }>({
        scope,
        operation: "click",
        input: { selector },
        tabId: target,
      });
    const [{ popups, ...rest }, during] = yield* Effect.all(
      [
        click("#sign-in", tabId!),
        broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "status",
          input: {},
          tabId: tabId!,
        }),
      ],
      { concurrency: 2 },
    );
    expect(rest).toEqual({});
    expect(during).not.toHaveProperty("blockedPopups");
    expect(popups).toEqual([{ tabId: expect.any(String), url }]);
    const popup = popups![0]!.tabId;
    const status = yield* broker.invoke<PreviewAutomationStatus>({
      scope,
      operation: "status",
      input: {},
      tabId: tabId!,
    });
    expect(status.tabs).toContainEqual(
      expect.objectContaining({
        tabId: popup,
        openerTabId: tabId,
        ownedByCaller: true,
        ardiaProfile: expect.objectContaining({ id: "main", exclusive: true }),
      }),
    );
    expect(yield* click("#done", popup)).toEqual({ tabClosed: true });
    expect(yield* click("#blocked", tabId!)).toEqual({ blockedPopups: [url] });
    expect(yield* click("#plain", tabId!)).not.toHaveProperty("popups");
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
    const manager = yield* Manager.PreviewManager;
    const blocked = yield* Effect.flip(
      manager.open({ threadId: scope.thread.threadId, runtime: "server" }),
    );
    expect(blocked.message).toContain(message);
    expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toEqual([]);
    vi.spyOn(cli, "profiles").mockResolvedValue([{ id: "main", name: "Main", default: true }]);
    expect(yield* browser.controlOffHost!).toBeNull();
  }).pipe(Effect.provide(layer)),
);

it.effect("shares a window across parallel opens and restarts, closing only owned tabs", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    let failClose = false;
    let created = 0;
    let serial = 0;
    const tabs = new Map<string, string>();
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
      vi.spyOn(cli, "browse").mockImplementation(async (_, args) => ({ targetId: args[1] }));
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
    yield* Effect.promise(() => first.windows.retire());
    tabs.set("human", "https://example.org/");
    const restarted = connect();
    const fresh = yield* Effect.promise(() => restarted.open("main"));
    expect(tabs.has(stale.tabId)).toBe(false);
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
