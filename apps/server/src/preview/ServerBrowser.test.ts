import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeVM from "node:vm";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type PreviewAutomationStatus,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
import { importCloseEvent, importModuleBase } from "./ArdiaImportX11.ts";
import { ArdiaImport, legacyProfileBusy, legacySource, recoverImport } from "./ArdiaImport.ts";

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
      }));
      vi.spyOn(ArdiaPage.prototype, "dialog").mockResolvedValue(null);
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

it("never clicks or types into a noneditable target", async () => {
  const cli = new ArdiaCli("unused", {}, ".");
  const browse = vi.spyOn(cli, "browse").mockResolvedValue({ editable: false });
  const page = new ArdiaPage(cli, {
    session: "session",
    tabId: "tab",
    windowId: "window",
    targetId: "target",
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
  "matches the displayed legacy profile, preserves the source and honors verified completion",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const profile = { id: "a/b", name: "Work", kind: "persistent" } as const;
      const source = path.join(root, "profiles", "a%2Fb", "Default", "Preferences");
      yield* fs.makeDirectory(path.dirname(source), { recursive: true });
      yield* fs.writeFileString(source, "fixture");
      const host = new ArdiaHost(root, "setup", "linux", { HOME: root }, root);
      const acquire = vi.spyOn(host, "acquire").mockRejectedValue(new Error("not expected"));
      const importer = new ArdiaImport(
        host,
        root,
        () => profile,
        async () => "unused",
      );
      const status = () => Effect.promise(() => importer.handle("owner", { action: "status" }));
      expect(yield* status()).toMatchObject({ state: "available", profileId: "a/b" });
      expect(
        yield* Effect.promise(() =>
          importer.handle("owner", { action: "start", profileId: "default", profile: "Default" }),
        ),
      ).toEqual({ state: "failed" });
      expect(acquire).not.toHaveBeenCalled();
      const legacy = yield* Effect.promise(() => legacySource(root, profile));
      yield* fs.writeFileString(legacy!.marker, "verified\n");
      expect(yield* status()).toEqual({ state: "hidden" });
      expect(yield* fs.readFileString(source)).toBe("fixture");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "recovers a staging link after interruption and never removes a replacement Chromium profile",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const stage = path.join(root, ".iglo-ardia-migration");
      const link = path.join(root, ".config", "chromium");
      const profile = path.join(stage, "profile");
      yield* fs.makeDirectory(path.dirname(link));
      for (const replaced of [false, true]) {
        yield* fs.makeDirectory(profile, { recursive: true });
        yield* fs.writeFileString(path.join(stage, "owner"), link);
        if (replaced) yield* fs.makeDirectory(link);
        else yield* fs.symlink(profile, link);
        yield* Effect.promise(() => recoverImport(root, root));
        expect(yield* fs.exists(stage)).toBe(false);
        expect(yield* fs.exists(link)).toBe(replaced);
      }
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

it.effect("only ignores stale Chromium locks on the same host and leaves them in place", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const lock = path.join(root, "SingletonLock");
    const busy = () => Effect.promise(() => legacyProfileBusy(root));
    expect(yield* busy()).toBe(false);
    for (const [target, expected] of [
      [NodeOS.hostname() + "-" + process.pid, true],
      ["other-host-2147483647", true],
      ["unknown", true],
      [NodeOS.hostname() + "-2147483647", false],
    ] as const) {
      yield* fs.symlink(target, lock);
      expect(yield* busy()).toBe(expected);
      expect(yield* fs.readLink(lock)).toBe(target);
      yield* fs.remove(lock);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("resolves native X11 dependencies beside the packaged launcher and locally in development", () => {
  const executable = "/home/test/.iglo.code/runtime/launcher/iglo.code";
  expect(importModuleBase("file:///$bunfs/root/iglo.code", executable)).toBe(executable);
  expect(importModuleBase(import.meta.url, executable)).toBe(import.meta.url);
});

it("addresses an ICCCM close request only to the importer without keyboard input", () => {
  const message = importCloseEvent(0x12345678, 0x1af, 0x2bc);
  expect([...message.subarray(0, 16)]).toEqual([
    33, 32, 0, 0, 0x78, 0x56, 0x34, 0x12, 0xaf, 1, 0, 0, 0xbc, 2, 0, 0,
  ]);
  expect(message.subarray(16)).toEqual(Buffer.alloc(16));
});
