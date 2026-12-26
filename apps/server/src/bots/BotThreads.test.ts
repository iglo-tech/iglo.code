import { assert, it } from "@effect/vitest";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import { target } from "../../testkit/Bots.ts";
import { makeRemote } from "./BotThreads.ts";

it.effect(
  "lets the paired link cap user-initiated bot calls independently of local launch defaults",
  () =>
    Effect.gen(function* () {
      const remote = makeRemote(
        {
          call: ({ limits }) => {
            assert.deepEqual(limits, { runtimeMode: "full-access", interactionMode: "default" });
            return Effect.fail(
              new OrchestratorMcpFailure({ code: "capability_denied", message: "Peer refused" }),
            );
          },
        },
        {},
      );
      const refusal = yield* Effect.flip(
        remote(
          target.environmentId,
          "thread_send",
          { threadId: target.threadId, message: "Retry" },
          OrchestratorMcpThreadSendResult,
        ),
      );
      assert.equal(refusal.message, "Peer refused");
    }),
);
