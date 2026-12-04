import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as AgentRoles from "../../../agentRoles/AgentRoles.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { AgentRolesToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(AgentRolesToolkit, {
  "iglo-code_agent_roles": McpToolAccess.reads(({ name }) =>
    Effect.gen(function* () {
      const roles = yield* AgentRoles.AgentRoles;
      const listed = yield* roles.list.pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
        ),
      );
      if (name === undefined) return listed;
      const role = listed.roles.find((candidate) => candidate.name === name);
      if (role === undefined) {
        const problem = listed.problems.find((candidate) => candidate.file.endsWith(`/${name}.md`));
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            problem === undefined
              ? `No agent role "${name}". Call without \`name\` to list them.`
              : `Role "${name}" cannot load: ${problem.message}`,
        });
      }
      return { ...listed, roles: [role], problems: [] };
    }),
  ),
});
