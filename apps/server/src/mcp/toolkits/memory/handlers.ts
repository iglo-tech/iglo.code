import * as Effect from "effect/Effect";

import * as MemoryService from "../../../memory/MemoryService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { getResult, keySourceLabel, prepareResult, searchResult } from "./output.ts";
import { MemoryToolkit } from "./tools.ts";

/** The calling thread names the project and checkout; the service checks every gate again. */
const callerTarget = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "Memory")),
  Effect.map((scope) => ({ threadId: scope.thread.threadId })),
);

export const layer = McpToolAccess.toLayer(MemoryToolkit, {
  memory_search: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const memory = yield* MemoryService.MemoryService;
      return searchResult(yield* memory.search(yield* callerTarget, input));
    }).pipe(Effect.catchTags({ ServerSettingsError: () => Effect.fail(unavailable()) })),
  ),
  memory_get: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const memory = yield* MemoryService.MemoryService;
      return getResult(yield* memory.get(yield* callerTarget, input.passageIds));
    }).pipe(Effect.catchTags({ ServerSettingsError: () => Effect.fail(unavailable()) })),
  ),
  memory_status: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const memory = yield* MemoryService.MemoryService;
      const status = yield* memory.status(yield* callerTarget);
      const environment = yield* memory.getStatus;
      return {
        enabled: true as const,
        version: environment.binary.version,
        keySource: keySourceLabel(status.credentials.source),
        documents: status.documents,
        chunks: status.chunks,
        index: status.index,
        stale: status.stale,
      };
    }).pipe(Effect.catchTags({ ServerSettingsError: () => Effect.fail(unavailable()) })),
  ),
  memory_prepare: McpToolAccess.actsAsCaller(() =>
    Effect.gen(function* () {
      const memory = yield* MemoryService.MemoryService;
      return prepareResult(yield* memory.prepare(yield* callerTarget));
    }).pipe(Effect.catchTags({ ServerSettingsError: () => Effect.fail(unavailable()) })),
  ),
});
