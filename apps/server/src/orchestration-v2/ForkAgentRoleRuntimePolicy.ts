import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AgentRoles from "../agentRoles/AgentRoles.ts";
import { botInstructions } from "./ForkBotInstructions.ts";
import { RuntimePolicyResolveError, RuntimePolicyV2 } from "./RuntimePolicy.ts";

/**
 * iglo.code fork: lays a thread's bound role, and a bot's instructions, over another runtime
 * policy. Every provider turn resolves its policy here, so each session of the thread, fresh or
 * compacted, carries them. A bound role that no longer loads fails the turn instead of running it
 * without its limits.
 */
export const layer: Layer.Layer<RuntimePolicyV2, never, RuntimePolicyV2 | AgentRoles.AgentRoles> =
  Layer.effect(
    RuntimePolicyV2,
    Effect.gen(function* () {
      const base = yield* RuntimePolicyV2;
      const roles = yield* AgentRoles.AgentRoles;
      return RuntimePolicyV2.of({
        resolve: Effect.fn("RuntimePolicyV2.resolveWithAgentRole")(function* (input) {
          const policy = yield* base.resolve(input);
          const roleName = input.thread.agentRole;
          const bot = input.thread.bot === undefined ? "" : botInstructions(input.thread.bot.brief);
          if (roleName == null && bot === "") return policy;
          const roleInstructions =
            roleName == null
              ? ""
              : yield* roles.instructionsFor({ roleName, projectId: input.thread.projectId }).pipe(
                  Effect.mapError(
                    (error) =>
                      new RuntimePolicyResolveError({
                        projectId: input.thread.projectId,
                        providerInstanceId: input.modelSelection.instanceId,
                        cause: error.message,
                      }),
                  ),
                );
          return ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            ...policy,
            agentRoleInstructions: [roleInstructions, bot]
              .filter((text) => text !== "")
              .join("\n\n"),
          });
        }),
      });
    }),
  );
