import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Manager from "../preview/Manager.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as RegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import { liveThreadShell, liveThreadsLayer } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as LinuxDesktop from "./LinuxDesktop.ts";
import * as ThreadDesktops from "./ThreadDesktops.ts";

const environmentId = EnvironmentId.make("lab");
const agent = (name: string): McpThreadInvocationScope => ({
  environmentId,
  requestNamespace: name,
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  thread: {
    threadId: ThreadId.make(name),
    providerSessionId: name,
    providerInstanceId: ProviderInstanceId.make("codex"),
    subagent: name === "child",
  },
});
const parent = agent("parent");
const child = agent("child");
const setup = Effect.gen(function* () {
  const live = new Map<string, Deferred.Deferred<void>>();
  const cancelled = new Set<ThreadId>();
  const runId = RunId.make("run");
  const running = yield* Deferred.make<void>();
  let displays = 0;
  const inputs: string[] = [];
  const manager = yield* Manager.make.pipe(Effect.provide(NodeCrypto.layer));
  let captures = 0;
  let revoke: (scope: McpThreadInvocationScope) => void = () => {};
  const host = LinuxDesktop.LinuxDesktop.of({
    start: Effect.gen(function* () {
      const DISPLAY = String(++displays);
      const lost = yield* Deferred.make<void>();
      live.set(DISPLAY, lost);
      yield* Effect.addFinalizer(() => Effect.sync(() => live.delete(DISPLAY)));
      return { env: { DISPLAY }, exited: Deferred.await(lost) };
    }),
    launch: () => Effect.die("unused"),
    run: ({ env }, { command }) =>
      command === "wait"
        ? Deferred.succeed(running, undefined).pipe(Effect.andThen(Effect.never))
        : Effect.succeed({
            code: 0,
            stdout: command === "swaymsg" ? "{}" : env.DISPLAY!,
            stderr: "",
          }),
    frame: ({ env }) =>
      Effect.sync(() => {
        captures++;
        return new Uint8Array([Number(env.DISPLAY)]);
      }),
    input: ({ env }, cmd) =>
      Effect.sync(() => {
        inputs.push([env.DISPLAY, cmd.command, ...cmd.args, cmd.stdin].join(" ").trim());
      }),
  });
  const service = yield* ThreadDesktops.make.pipe(
    Effect.provideService(LinuxDesktop.LinuxDesktop, host),
    Effect.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        Layer.succeed(Manager.PreviewManager, manager),
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getDescriptor: Effect.die("unused"),
          getEnvironmentId: Effect.succeed(environmentId),
        }),
        Layer.effect(
          McpSessionRegistry.McpSessionRegistry,
          Effect.map(McpSessionRegistry.McpSessionRegistry, (registry) => ({
            ...registry,
            onRevoke: (f) => {
              revoke = f;
              return () => {};
            },
          })),
        ).pipe(Layer.provide(RegistryTestkit.layer)),
        Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (threads) => ({
            ...threads,
            getThreadShell: (id) =>
              Effect.succeed({
                ...liveThreadShell(id, {
                  activeRunId: runId,
                  runtimeMode: id === "restricted" ? "auto" : "full-access",
                }),
                latestRunStopRequested: cancelled.has(id),
              }),
          })),
        ).pipe(Layer.provide(liveThreadsLayer)),
      ),
    ),
  );
  const list = (owner: McpThreadInvocationScope) =>
    manager.list({ threadId: owner.thread.threadId }).pipe(Effect.map((s) => s.sessions));
  const attach = Effect.fn("test.attach")(function* (
    owner: McpThreadInvocationScope,
    canOperate = true,
  ) {
    const threadId = owner.thread.threadId;
    const tab = (yield* list(owner))[0]!;
    expect(tab).toMatchObject({
      nativeDesktop: true,
      runtime: "server",
      headless: true,
      reveal: true,
    });
    const options = {
      threadId,
      tabId: tab.tabId,
      canOperate,
      quality: 70,
      maxWidth: 1280,
      maxHeight: 800,
    };
    const viewer = yield* service.attachViewer(options);
    if (!viewer) return yield* Effect.die("Missing desktop");
    const next = Queue.take(viewer.output);
    expect(yield* next).toMatchObject({ _tag: "viewport", width: 1280, height: 800 });
    return { ...viewer, next, options, close: manager.close(options) };
  });
  return {
    service,
    list,
    attach,
    inputs,
    captures: () => captures,
    live,
    running: Deferred.await(running),
    wait: service.act(parent, runId, { action: "run", command: "wait" }),
    cancelled,
    revoke: (scope: McpThreadInvocationScope) => revoke(scope),
    start: (scope: McpThreadInvocationScope) => service.act(scope, runId, { action: "start" }),
    read: (scope: McpThreadInvocationScope) =>
      service.act(scope, runId, { action: "run", command: "display" }),
  };
});
it.effect("only the live full-access owner can start and reuse a display", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    for (const scope of [
      agent("restricted"),
      { ...parent, environmentId: EnvironmentId.make("away") },
      { ...parent, runtimeModeCeiling: "auto" as const },
    ]) {
      expect((yield* t.start(scope).pipe(Effect.flip)).reason).toBe("denied");
    }
    expect(
      (yield* t.service.act(parent, RunId.make("old"), { action: "start" }).pipe(Effect.flip))
        .reason,
    ).toBe("denied");
    expect(t.live.size).toBe(0);
    yield* t.start(parent);
    yield* t.start(parent);
    expect((yield* t.read(child).pipe(Effect.flip)).reason).toBe("closed");
    yield* t.start(child);
    expect((yield* t.read(parent)).stdout).toBe("1");
    expect((yield* t.read(child)).stdout).toBe("2");
    expect(
      (yield* t
        .read({ ...parent, thread: { ...parent.thread, providerSessionId: "other" } })
        .pipe(Effect.flip)).reason,
    ).toBe("denied");
    expect(t.captures()).toBe(0);
    const a = yield* t.attach(parent);
    const b = yield* t.attach(child);
    expect(
      yield* t.service.attachViewer({ ...a.options, threadId: child.thread.threadId }),
    ).toBeUndefined();
    for (const [index, v] of [a, b].entries()) {
      expect(yield* v.next).toMatchObject({ _tag: "control", controller: "agent" });
      expect(yield* v.next).toMatchObject({ _tag: "frame", data: new Uint8Array([index + 1]) });
      yield* v.input({ type: "takeControl" });
      expect(yield* v.next).toMatchObject({ controller: "you" });
      yield* v.input({ type: "mouse", action: "down", button: "left", x: 14, y: 25 });
      yield* v.input({ type: "text", text: "test-" + index });
    }
    expect(t.inputs).toEqual([
      "1 swaymsg -q seat seat0 cursor set 14 25 , seat seat0 cursor press button1",
      "1 wtype - test-0",
      "2 swaymsg -q seat seat0 cursor set 14 25 , seat seat0 cursor press button1",
      "2 wtype - test-1",
    ]);
    expect((yield* t.read(parent).pipe(Effect.flip)).reason).toBe("busy");
    yield* a.input({ type: "releaseControl" });
    expect((yield* t.read(parent)).stdout).toBe("1");
    t.revoke(parent);
    yield* TestClock.adjust("1 second");
    expect([...t.live.keys()]).toEqual(["2"]);
    t.cancelled.add(child.thread.threadId);
    yield* TestClock.adjust("1 second");
    expect(yield* t.list(child)).toEqual([]);
    expect(t.live.size).toBe(0);
  }),
);
it.effect("read-only streams cannot take control and disconnect releases input", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    yield* t.start(parent);
    const a = yield* t.attach(parent, false);
    yield* a.input({ type: "takeControl" });
    yield* a.input({ type: "text", text: "ignored" });
    expect(t.inputs).toEqual([]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const b = yield* t.attach(parent);
        yield* b.input({ type: "takeControl" });
        expect((yield* t.read(parent).pipe(Effect.flip)).reason).toBe("busy");
      }),
    );
    expect((yield* t.read(parent)).stdout).toBe("1");
  }),
);
it.effect("Preview close during a command reports closure to the agent", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    yield* t.start(parent);
    const a = yield* t.attach(parent);
    const command = yield* t.wait.pipe(Effect.flip, Effect.forkScoped);
    yield* t.running;
    const queued = yield* t
      .read(parent)
      .pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
    yield* a.close;
    expect((yield* Fiber.join(command)).reason).toBe("closed");
    expect((yield* Fiber.join(queued)).reason).toBe("closed");
    expect(yield* t.list(parent)).toEqual([]);
  }),
);
it.effect("host loss invalidates the tab and a fresh start gets a new identity", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    yield* t.start(parent);
    const a = yield* t.attach(parent);
    yield* Deferred.succeed(t.live.get("1")!, undefined);
    yield* TestClock.adjust("1 second");
    expect(yield* t.list(parent)).toEqual([]);
    yield* t.start(parent);
    expect(yield* t.service.attachViewer(a.options)).toBeUndefined();
    expect((yield* t.attach(parent)).options.tabId).not.toBe(a.options.tabId);
  }),
);
