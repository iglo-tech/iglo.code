import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as ThreadDesktops from "../../../desktop/ThreadDesktops.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DesktopToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(DesktopToolkit, {
  thread_desktop: McpToolAccess.actsAsCaller((input, runId) =>
    Effect.gen(function* () {
      const caller = yield* McpInvocationContext.requireThreadScope(
        yield* McpInvocationContext.McpInvocationContext,
        "thread_desktop",
      );
      const desktops = yield* ThreadDesktops.ThreadDesktops;
      return yield* desktops.act(caller, runId, input).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: error.reason === "denied" ? "capability_denied" : "invalid_request",
              message: error.message,
            }),
        ),
      );
    }),
  ),
});
