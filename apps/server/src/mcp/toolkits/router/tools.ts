// Fork: the global input router's measurements, for agents. It never spends a model call; routing
// a message is the user's dialog, and agents send with iglo-code_thread_send/iglo-code_thread_launch.
import {
  ForkRouterReadResult,
  IsoDateTime,
  OrchestratorMcpFailure,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ForkRouter from "../../../forkRouter/ForkRouter.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const RouterToolInput = Schema.Struct({
  action: Schema.Literals(["stats", "moves"]),
  threadId: Schema.optional(ThreadId.annotate({ description: "For moves: the thread." })),
  since: Schema.optional(IsoDateTime.annotate({ description: "For stats: period start." })),
  until: Schema.optional(IsoDateTime.annotate({ description: "For stats: period end; now." })),
});

const RouterTool = Tool.make("iglo-code_router", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, ForkRouter.ForkRouter],
  description:
    "The user's global input router. `stats`: routed messages by method, moves, classifier move rate, and role-bound threads created by the router vs manually. `moves`: messages moved from or to `threadId`.",
  parameters: RouterToolInput,
  success: ForkRouterReadResult,
})
  .annotate(Tool.Title, "Message routing stats")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const RouterToolkit = Toolkit.make(RouterTool);
