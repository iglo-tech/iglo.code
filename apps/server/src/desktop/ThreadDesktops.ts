import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadDesktop, ThreadDesktopControl } from "@t3tools/contracts/rpc";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { allowsRemoteClients } from "../policy/managedLimits.ts";
import * as LinuxDesktop from "./LinuxDesktop.ts";
import { DesktopError } from "./LinuxDesktop.ts";

export const DesktopRequest = Schema.Struct({
  action: Schema.Literals(["start", "launch", "run", "close"]),
  command: Schema.optional(Schema.NonEmptyString),
  args: Schema.optional(Schema.Array(Schema.String)),
  cwd: Schema.optional(Schema.String),
});
export const DesktopResult = Schema.Struct({
  status: Schema.Literals(["started", "launched", "finished", "closed"]),
  code: Schema.optional(Schema.NullOr(Schema.Number)),
  stdout: Schema.optional(Schema.String),
  stderr: Schema.optional(Schema.String),
});

type Owner = { readonly caller: McpThreadInvocationScope; readonly runId: RunId };
type State = Omit<ThreadDesktop, "watchId">;
interface Session extends Owner {
  readonly sessionId: string;
  readonly scope: Scope.Closeable;
  readonly revoked: Deferred.Deferred<void>;
  readonly closed: Deferred.Deferred<void>;
  readonly display: LinuxDesktop.Display;
}

export class ThreadDesktops extends Context.Service<
  ThreadDesktops,
  {
    readonly act: (
      caller: McpThreadInvocationScope,
      runId: RunId | null,
      input: typeof DesktopRequest.Type,
    ) => Effect.Effect<typeof DesktopResult.Type, DesktopError>;
    readonly watch: (threadId: ThreadId) => Stream.Stream<ThreadDesktop | null>;
    readonly control: (input: ThreadDesktopControl) => Effect.Effect<boolean>;
  }
>()("t3/desktop/ThreadDesktops") {}

export const make = Effect.gen(function* () {
  const root = yield* Effect.scope;
  const host = yield* LinuxDesktop.LinuxDesktop;
  const random = yield* SecureRandom.SecureRandom;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const enabled = allowsRemoteClients(policy);
  const sessions = new Map<ThreadId, Session>();
  const starting = new Set<ThreadId>();
  const watchers = new Map<string, ThreadId>();
  const revoked = new WeakSet<McpThreadInvocationScope["thread"]>();
  const states = yield* SubscriptionRef.make<ReadonlyMap<ThreadId, State>>(new Map());
  let viewer: { session: Session; watchId: string; fiber: Fiber.Fiber<void> } | undefined;

  const unsubscribe = registry.onRevoke?.(({ thread }) => {
    revoked.add(thread);
    const session = sessions.get(thread.threadId);
    if (session?.caller.thread.providerSessionId === thread.providerSessionId)
      Deferred.doneUnsafe(session.revoked, Effect.void);
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => unsubscribe?.()));

  const active = Effect.fn("ThreadDesktops.active")(function* ({ caller, runId }: Owner) {
    const { thread } = caller;
    const shell = yield* threads
      .getThreadShell(thread.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    return (
      caller.environmentId === environmentId &&
      caller.capabilities.has("orchestration") &&
      !revoked.has(thread) &&
      (caller.runtimeModeCeiling ?? "full-access") === "full-access" &&
      shell?.activeRunId === runId &&
      shell.providerInstanceId === thread.providerInstanceId &&
      shell.runtimeMode === "full-access" &&
      shell.interactionMode === "default" &&
      shell.deletedAt === null &&
      shell.archivedAt === null &&
      !shell.latestRunStopRequested
    );
  });

  const publish = (session: Session, status: State["viewer"], url: string | null = null) =>
    SubscriptionRef.update(states, (current) => {
      const id = session.caller.thread.threadId;
      if (sessions.get(id) !== session) return current;
      return new Map(current).set(id, {
        sessionId: session.sessionId,
        sharedX11: session.display.sharedX11,
        viewer: status,
        url,
      });
    });

  const close = Effect.fn("ThreadDesktops.close")(function* (session: Session) {
    const id = session.caller.thread.threadId;
    if (sessions.get(id) !== session) return yield* Deferred.await(session.closed);
    sessions.delete(id);
    yield* Scope.close(session.scope, Exit.void);
    yield* SubscriptionRef.update(states, (current) => {
      if (current.get(id)?.sessionId !== session.sessionId) return current;
      const next = new Map(current);
      next.delete(id);
      return next;
    });
    yield* Deferred.succeed(session.closed, undefined);
  }, Effect.uninterruptible);

  const start = Effect.fn("ThreadDesktops.start")(function* (owner: Owner) {
    const id = owner.caller.thread.threadId;
    if (starting.has(id)) return yield* new DesktopError({ reason: "command" });
    starting.add(id);
    const scope = yield* Scope.fork(root);
    const acquire = Effect.gen(function* () {
      const display = yield* host.start.pipe(Scope.provide(scope));
      const session: Session = {
        ...owner,
        display,
        scope,
        sessionId: yield* random.uuidV4(),
        revoked: yield* Deferred.make<void>(),
        closed: yield* Deferred.make<void>(),
      };
      if (!(yield* active(owner))) return yield* new DesktopError({ reason: "denied" });
      sessions.set(id, session);
      yield* publish(session, enabled ? "private" : "disabled");
      const ended = Effect.gen(function* () {
        do {
          yield* Effect.sleep("1 second");
        } while (yield* active(session));
      });
      yield* Effect.raceAllFirst([display.exited, Deferred.await(session.revoked), ended]).pipe(
        Effect.andThen(close(session)),
        Effect.raceFirst(Deferred.await(session.closed)),
        Effect.forkIn(root),
      );
    });
    yield* acquire.pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          starting.delete(id);
          if (Exit.isFailure(exit)) {
            const session = sessions.get(id);
            if (session?.scope === scope) yield* close(session);
            else yield* Scope.close(scope, exit);
          }
        }),
      ),
    );
  });

  const act: ThreadDesktops["Service"]["act"] = Effect.fn("ThreadDesktops.act")(
    function* (caller, runId, input) {
      if (!runId || !(yield* active({ caller, runId })))
        return yield* new DesktopError({ reason: "denied" });
      let current = sessions.get(caller.thread.threadId);
      if (
        current &&
        (current.runId !== runId ||
          current.caller.thread.providerSessionId !== caller.thread.providerSessionId)
      ) {
        if (yield* active(current)) return yield* new DesktopError({ reason: "denied" });
        yield* close(current);
        if (sessions.has(caller.thread.threadId))
          return yield* new DesktopError({ reason: "denied" });
        current = undefined;
      }
      if (input.action === "start") {
        if (!current) yield* start({ caller, runId });
        return { status: "started" as const };
      }
      if (!current) return yield* new DesktopError({ reason: "closed" });
      if (input.action === "close") {
        yield* close(current);
        return { status: "closed" as const };
      }
      if (
        !input.command ||
        input.command.startsWith("-") ||
        input.command.includes("=") ||
        (input.cwd !== undefined && !input.cwd.startsWith("/"))
      )
        return yield* new DesktopError({ reason: "command" });
      const command = { command: input.command, args: input.args ?? [], cwd: input.cwd };
      if (input.action === "launch") {
        yield* host.launch(current.display, command).pipe(Scope.provide(current.scope));
        return { status: "launched" as const };
      }
      const result = yield* host.run(current.display, command).pipe(Effect.forkIn(current.scope));
      const exit = yield* Fiber.await(result).pipe(
        Effect.onInterrupt(() => Fiber.interrupt(result)),
      );
      if (Exit.hasInterrupts(exit) && sessions.get(caller.thread.threadId) !== current)
        return yield* new DesktopError({ reason: "closed" });
      return { status: "finished" as const, ...(yield* exit) };
    },
  );

  const watch = (id: ThreadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const watchId = yield* random.uuidV4();
        watchers.set(watchId, id);
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            watchers.delete(watchId);
            if (viewer?.watchId === watchId) yield* Fiber.interrupt(viewer.fiber);
          }),
        );
        return SubscriptionRef.changes(states).pipe(
          Stream.map((all) => all.get(id)),
          Stream.changes,
          Stream.map((state) => (state ? { ...state, watchId } : null)),
        );
      }),
    );

  const control = Effect.fn("ThreadDesktops.control")(function* (input: ThreadDesktopControl) {
    const session = sessions.get(input.threadId);
    if (
      !session ||
      session.sessionId !== input.sessionId ||
      watchers.get(input.watchId) !== input.threadId
    )
      return false;
    if (input.action === "close") {
      yield* close(session);
      return true;
    }
    if (input.action === "stop") {
      if (viewer?.session === session) yield* Fiber.interrupt(viewer.fiber);
      return true;
    }
    if (
      !enabled ||
      !(yield* active(session)) ||
      sessions.get(input.threadId) !== session ||
      !watchers.has(input.watchId)
    )
      return false;
    if (viewer) {
      if (viewer.session !== session) yield* publish(session, "busy");
      return true;
    }
    const begin = Deferred.makeUnsafe<void>();
    const task = host
      .share(session.display, (url) => publish(session, "sharing", url))
      .pipe(
        Effect.scoped,
        (share) => Deferred.await(begin).pipe(Effect.andThen(share)),
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            viewer = undefined;
            const error = Exit.findErrorOption(exit);
            yield* publish(
              session,
              Exit.hasInterrupts(exit)
                ? "private"
                : error._tag === "Some" && error.value.reason === "busy"
                  ? "busy"
                  : "failed",
            );
          }),
        ),
        Effect.ignore,
      );
    const fiber = yield* task.pipe(Effect.forkIn(session.scope, { startImmediately: true }));
    viewer = { session, watchId: input.watchId, fiber };
    yield* publish(session, "starting");
    yield* Deferred.succeed(begin, undefined);
    return true;
  }, Effect.uninterruptible);

  return ThreadDesktops.of({ act, watch, control });
});

export const layer = Layer.effect(ThreadDesktops, make).pipe(Layer.provide(LinuxDesktop.layer));
