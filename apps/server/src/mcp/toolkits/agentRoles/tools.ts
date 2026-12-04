import { AgentRoleName, AgentRolesListResult, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as AgentRoles from "../../../agentRoles/AgentRoles.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

/** iglo.code fork: the user's role files, for routing work and binding threads to a role. */
const AgentRolesTool = Tool.make("iglo-code_agent_roles", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, AgentRoles.AgentRoles],
  description:
    "List the user's agent roles. `description` says when to route work to a role. Bind one with `agentRole` when launching, creating, or delegating a thread, or `iglo-code_thread_update` `set_role`. `problems`: role files that fail to load.",
  parameters: Schema.Struct({
    name: Schema.optional(AgentRoleName.annotate({ description: "Only this role." })),
  }),
  success: AgentRolesListResult,
})
  .annotate(Tool.Title, "List agent roles")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const AgentRolesToolkit = Toolkit.make(AgentRolesTool);
