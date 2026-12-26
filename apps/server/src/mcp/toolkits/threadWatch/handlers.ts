import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ThreadWatchService } from "../../../orchestration-v2/ThreadWatchService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertTargetWithinLimits, readCaller, unavailable } from "../../threadAccess.ts";
import { ThreadWatchToolkit } from "./tools.ts";

const caller = Effect.gen(function* () {
  const identity = yield* readCaller();
  if (
    identity.scope.thread === undefined ||
    identity.scope.thread.subagent === true ||
    identity.scope.client?.linked === true
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Thread watches require a local top-level thread.",
    });
  }
  return { ...identity, threadId: identity.scope.thread.threadId };
});

const isMcpFailure = Schema.is(OrchestratorMcpFailure);

const hideStorageError = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => (isMcpFailure(cause) ? cause : unavailable())));

export const layer = McpToolAccess.toLayer(ThreadWatchToolkit, {
  watch_thread: McpToolAccess.actsAsCaller((input) =>
    hideStorageError(
      Effect.gen(function* () {
        const identity = yield* caller;
        const service = yield* ThreadWatchService;
        return yield* service.set(identity.threadId, input.threadId, input, (lead) =>
          assertTargetWithinLimits(identity.limits, lead, identity.scope.client),
        );
      }),
    ),
  ),
  unwatch_thread: McpToolAccess.actsAsCaller((input) =>
    hideStorageError(
      Effect.gen(function* () {
        const identity = yield* caller;
        const service = yield* ThreadWatchService;
        return yield* service.remove(identity.threadId, input.threadId);
      }),
    ),
  ),
  watched_threads: McpToolAccess.readsAsCaller(() =>
    hideStorageError(
      Effect.gen(function* () {
        const identity = yield* caller;
        const service = yield* ThreadWatchService;
        return yield* service.list(identity.threadId);
      }),
    ),
  ),
  thread_signal: McpToolAccess.actsAsCaller((input) =>
    hideStorageError(
      Effect.gen(function* () {
        const identity = yield* caller;
        const service = yield* ThreadWatchService;
        return yield* service.signal(identity.threadId, input.event, input.summary);
      }),
    ),
  ),
});
