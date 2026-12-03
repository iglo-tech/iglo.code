import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AgentRoles from "../agentRoles/AgentRoles.ts";
import { RuntimePolicyResolveError, RuntimePolicyV2 } from "./RuntimePolicy.ts";

/**
 * iglo.code fork: lays a thread's bound role over another runtime policy. Every provider turn
 * resolves its policy here, so each session of the thread, fresh or compacted, carries the role.
 * A bound role that no longer loads fails the turn instead of running it without its limits.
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
          if (roleName == null) return policy;
          const agentRoleInstructions = yield* roles
            .instructionsFor({ roleName, projectId: input.thread.projectId })
            .pipe(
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
            agentRoleInstructions,
          });
        }),
      });
    }),
  );
