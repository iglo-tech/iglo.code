import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { isBotTask } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { botInstructions } from "./ForkBotInstructions.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";

/**
 * iglo.code fork: lays a bot thread's instructions over another runtime policy. Every provider
 * turn resolves its policy here, so each session of the thread, fresh or compacted, carries them.
 */
export const layer: Layer.Layer<RuntimePolicyV2, never, RuntimePolicyV2> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicyV2;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithBot")(function* (input) {
        const policy = yield* base.resolve(input);
        if (!isBotTask(input.thread)) return policy;
        return ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          ...policy,
          interactionMode: "default",
          botTask: true,
          ...(input.thread.bot && {
            botInstructions: botInstructions(input.thread.bot.brief, input.thread.bot),
          }),
        });
      }),
    });
  }),
);
