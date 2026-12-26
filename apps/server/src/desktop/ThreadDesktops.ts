import { type RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as DesktopPreview from "./DesktopPreview.ts";
import * as Manager from "../preview/Manager.ts";
import type { ServerBrowser, ServerBrowserViewer } from "../preview/ServerBrowser.ts";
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
interface Session extends Owner {
  tabId: string;
  readonly preview: Effect.Success<ReturnType<typeof DesktopPreview.make>>;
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
    readonly attachViewer: (
      input: Parameters<ServerBrowser["Service"]["attachViewer"]>[0],
    ) => Effect.Effect<ServerBrowserViewer | undefined, never, Scope.Scope>;
  }
>()("t3/desktop/ThreadDesktops") {}

export const make = Effect.gen(function* () {
  const root = yield* Effect.scope;
  const runPromiseExit = Effect.runPromiseExitWith(yield* Effect.context<never>());
  const host = yield* LinuxDesktop.LinuxDesktop;
  const random = yield* SecureRandom.SecureRandom;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const manager = yield* Manager.PreviewManager;
  const sessions = new Map<ThreadId, Session>();
  const starting = new Set<ThreadId>();
  const revoked = new WeakSet<McpThreadInvocationScope["thread"]>();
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

  const dispose = Effect.fn("ThreadDesktops.close")(function* (session: Session) {
    const id = session.caller.thread.threadId;
    if (sessions.get(id) !== session) return yield* Deferred.await(session.closed);
    sessions.delete(id);
    yield* Scope.close(session.scope, Exit.void);
    yield* session.preview.close;
    yield* Deferred.succeed(session.closed, undefined);
  }, Effect.uninterruptible);

  yield* manager.registerBeforeClose((targets) =>
    Effect.forEach(
      targets,
      (tab) => {
        const current = sessions.get(ThreadId.make(tab.threadId));
        return current?.tabId === tab.tabId ? dispose(current) : Effect.void;
      },
      { discard: true },
    ),
  );
  const close = (session: Session) =>
    manager
      .close({ threadId: session.caller.thread.threadId, tabId: session.tabId })
      .pipe(Effect.ignore, Effect.andThen(dispose(session)), Effect.uninterruptible);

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
        tabId: "",
        preview: yield* DesktopPreview.make(
          host,
          display,
          owner.caller.thread.providerSessionId,
        ).pipe(Scope.provide(scope)),
        revoked: yield* Deferred.make<void>(),
        closed: yield* Deferred.make<void>(),
      };
      if (!(yield* active(owner))) return yield* new DesktopError({ reason: "denied" });
      yield* manager
        .open({
          threadId: id,
          runtime: "server",
          nativeDesktop: true,
          reveal: true,
          beforePublish: ({ tabId }) => {
            session.tabId = tabId;
            sessions.set(id, session);
          },
        })
        .pipe(
          Effect.mapError((cause) => new DesktopError({ reason: "command", cause })),
          Effect.uninterruptible,
        );
      const ended = Effect.gen(function* () {
        do {
          yield* Effect.sleep("1 second");
        } while (yield* active(session));
      });
      yield* Effect.raceAllFirst([
        display.exited,
        session.preview.failed,
        Deferred.await(session.revoked),
        ended,
      ]).pipe(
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
      const session = current;
      const isCurrent = () => sessions.get(caller.thread.threadId) === session;
      const run = Effect.gen(function* () {
        if (!isCurrent()) return yield* new DesktopError({ reason: "closed" });
        if (input.action === "launch") {
          yield* host.launch(session.display, command).pipe(Scope.provide(session.scope));
          return { status: "launched" as const };
        }
        const result = yield* host.run(session.display, command).pipe(Effect.forkIn(session.scope));
        const exit = yield* Fiber.await(result).pipe(
          Effect.onInterrupt(() => Fiber.interrupt(result)),
        );
        if (Exit.hasInterrupts(exit) && !isCurrent())
          return yield* new DesktopError({ reason: "closed" });
        return { status: "finished" as const, ...(yield* exit) };
      });
      const outcome = yield* Effect.tryPromise({
        try: (signal) =>
          session.preview.control.agent(caller.thread.providerSessionId, () =>
            runPromiseExit(run, { signal }),
          ),
        catch: () => new DesktopError({ reason: isCurrent() ? "busy" : "closed" }),
      });
      return yield* outcome;
    },
  );

  const attachViewer: ThreadDesktops["Service"]["attachViewer"] = Effect.fn(
    "ThreadDesktops.attachViewer",
  )(function* (input) {
    const id = ThreadId.make(input.threadId);
    const session = sessions.get(id);
    if (!session || session.tabId !== input.tabId) return;
    const viewerId = yield* random.uuidV4();
    if (!(yield* active(session)) || sessions.get(id) !== session) return;
    return yield* session.preview.attach(
      viewerId,
      input.canOperate,
      input.paused ?? false,
      input.maxWidth,
      input.maxHeight,
    );
  });
  return ThreadDesktops.of({ act, attachViewer });
});
export const layer = Layer.effect(ThreadDesktops, make).pipe(Layer.provide(LinuxDesktop.layer));
