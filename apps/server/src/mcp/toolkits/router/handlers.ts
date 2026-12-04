import { type ForkRouterError, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ForkRouter from "../../../forkRouter/ForkRouter.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { RouterToolkit } from "./tools.ts";

const failure = (code: "invalid_request" | "orchestration_error", message: string) =>
  new OrchestratorMcpFailure({ code, message });

export const layer = McpToolAccess.toLayer(RouterToolkit, {
  "iglo-code_router": McpToolAccess.reads(
    Effect.fn("RouterMcp.router")(function* (input) {
      const router = yield* ForkRouter.ForkRouter;
      const asFailure = Effect.mapError((error: ForkRouterError) =>
        failure("orchestration_error", error.message),
      );
      switch (input.action) {
        case "moves": {
          if (input.threadId === undefined) {
            return yield* failure("invalid_request", "moves requires `threadId`.");
          }
          return yield* router.read({ type: "moves", threadId: input.threadId }).pipe(asFailure);
        }
        case "stats":
          return yield* router
            .read({
              type: "stats",
              ...(input.since === undefined ? {} : { since: input.since }),
              ...(input.until === undefined ? {} : { until: input.until }),
            })
            .pipe(asFailure);
      }
    }),
  ),
});
