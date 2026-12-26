import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadDesktop } from "@t3tools/contracts/rpc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as RegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import { liveThreadShell, liveThreadsLayer } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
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
  let viewers = 0;
  let revoke: (scope: McpThreadInvocationScope) => void = () => {};
  const host = LinuxDesktop.LinuxDesktop.of({
    start: Effect.gen(function* () {
      const DISPLAY = String(++displays);
      const lost = yield* Deferred.make<void>();
      live.set(DISPLAY, lost);
      yield* Effect.addFinalizer(() => Effect.sync(() => live.delete(DISPLAY)));
      return { env: { DISPLAY }, sharedX11: true, exited: Deferred.await(lost) };
    }),
    launch: () => Effect.die("unused"),
    run: ({ env }, { command }) =>
      command === "wait"
        ? Deferred.succeed(running, undefined).pipe(Effect.andThen(Effect.never))
        : Effect.succeed({ code: 0, stdout: env.DISPLAY!, stderr: "" }),
    share: (_, ready) =>
      Effect.gen(function* () {
        viewers++;
        yield* Effect.addFinalizer(() => Effect.sync(() => viewers--));
        yield* ready("https://lab.example.ts.net:17443/");
        return yield* Effect.never;
      }),
  });
  const service = yield* ThreadDesktops.make.pipe(
    Effect.provideService(LinuxDesktop.LinuxDesktop, host),
    Effect.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        ManagedPolicy.layerTest(),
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
  const watch = Effect.fn("test.watch")(function* (caller: McpThreadInvocationScope) {
    const threadId = caller.thread.threadId;
    const queue = yield* Queue.unbounded<ThreadDesktop | null>();
    const fiber = yield* service.watch(threadId).pipe(
      Stream.runForEach((state) => Queue.offer(queue, state)),
      Effect.forkScoped,
    );
    const next = Queue.take(queue);
    const state = yield* next;
    if (!state) return yield* Effect.die("No desktop");
    return {
      state,
      next,
      disconnect: Fiber.interrupt(fiber),
      share: service.control({ ...state, threadId, action: "share" }),
      stop: service.control({ ...state, threadId, action: "stop" }),
    };
  });
  return {
    service,
    watch,
    live,
    running: Deferred.await(running),
    wait: service.act(parent, runId, { action: "run", command: "wait" }),
    viewers: () => viewers,
    cancelled,
    revoke: (scope: McpThreadInvocationScope) => revoke(scope),
    start: (scope: McpThreadInvocationScope) => service.act(scope, runId, { action: "start" }),
    read: (scope: McpThreadInvocationScope) =>
      service.act(scope, runId, { action: "run", command: "display" }),
  };
});

it.effect("viewing a browser thread allocates neither a compositor nor a viewer", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    expect(
      yield* t.service.watch(parent.thread.threadId).pipe(Stream.take(1), Stream.runCollect),
    ).toEqual([null]);
    expect(t.live.size).toBe(0);
    expect(t.viewers()).toBe(0);
  }),
);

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
    const a = yield* t.watch(parent);
    const b = yield* t.watch(child);
    expect(a.state.sharedX11).toBe(true);
    expect(t.viewers()).toBe(0);
    expect(
      yield* t.service.control({ ...a.state, threadId: child.thread.threadId, action: "share" }),
    ).toBe(false);
    yield* a.share;
    expect((yield* a.next)?.viewer).toBe("starting");
    expect((yield* a.next)?.viewer).toBe("sharing");
    yield* b.share;
    expect((yield* b.next)?.viewer).toBe("busy");
    expect(t.viewers()).toBe(1);
    yield* a.disconnect;
    expect(t.viewers()).toBe(0);
    expect(yield* a.share).toBe(false);
    yield* b.share;
    yield* b.next;
    expect((yield* b.next)?.viewer).toBe("sharing");
    yield* b.stop;
    expect((yield* b.next)?.viewer).toBe("private");
    expect(t.viewers()).toBe(0);
    t.revoke(parent);
    yield* TestClock.adjust("1 second");
    expect([...t.live.keys()]).toEqual(["2"]);
    t.cancelled.add(child.thread.threadId);
    yield* TestClock.adjust("1 second");
    expect(yield* b.next).toBeNull();
    expect(t.live.size).toBe(0);
  }),
);

it.effect("closing the desktop during a command reports closure to the agent", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    yield* t.start(parent);
    const watch = yield* t.watch(parent);
    const command = yield* t.wait.pipe(Effect.flip, Effect.forkScoped);
    yield* t.running;
    yield* t.service.control({ ...watch.state, threadId: parent.thread.threadId, action: "close" });
    expect((yield* Fiber.join(command)).reason).toBe("closed");
    expect(yield* watch.next).toBeNull();
  }),
);

it.effect(
  "losing the compositor withdraws the viewer and invalidates controls across restart",
  () =>
    Effect.gen(function* () {
      const t = yield* setup;
      yield* t.start(parent);
      const watch = yield* t.watch(parent);
      yield* watch.share;
      yield* watch.next;
      yield* watch.next;
      yield* Deferred.succeed(t.live.get("1")!, undefined);
      expect(yield* watch.next).toBeNull();
      expect(t.viewers()).toBe(0);
      yield* t.start(parent);
      expect(yield* watch.share).toBe(false);
      expect((yield* watch.next)?.viewer).toBe("private");
    }),
);
