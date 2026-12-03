import { describe, expect, it } from "@effect/vitest";
import {
  type Decision,
  type DecisionQueueSnapshot,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { Tool } from "effect/ai";

import * as DecisionQueue from "../../../decisions/DecisionQueue.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as DecisionHandlers from "./handlers.ts";
import { DecisionToolkit } from "./tools.ts";

const ASKER = ThreadId.make("thread-asker");
const LEAD = ThreadId.make("thread-lead");

const invocation = (
  threadId: ThreadId | undefined,
  access: "read-only" | "full-access" = "full-access",
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["orchestration"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread:
    threadId === undefined
      ? undefined
      : {
          threadId,
          providerSessionId: `session-${threadId}`,
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
  client:
    threadId === undefined
      ? { sessionId: "client-1", label: "CLI", access }
      : access === "read-only"
        ? { sessionId: "client-1", label: "CLI", access }
        : undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

const submit = {
  question: "Merge the refactor before the release?",
  options: [
    { id: "merge", label: "Merge now" },
    { id: "wait", label: "Wait for the release" },
  ],
  recommendedOptionId: "merge",
  defaultOptionId: "wait",
  deadlineMinutes: 60,
};

const makeHarness = Effect.fn("makeDecisionToolkitHarness")(function* (limit: number) {
  const delivered = yield* Queue.unbounded<Decision>();
  const queueLayer = DecisionQueue.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(DecisionQueue.DecisionDelivery, {
          deliver: (decision) => Queue.offer(delivered, decision).pipe(Effect.asVoid),
        }),
        ServerSettings.layerTest({ decisionQueueLimit: limit }),
        SqlitePersistence.layerMemory,
      ),
    ),
  );
  const dependencies = Layer.mergeAll(queueLayer, McpToolAccessTestkit.liveThreadsLayer);
  const context = yield* Layer.build(dependencies);
  const toolkit = yield* DecisionToolkit.pipe(
    Effect.provide(McpToolAccess.HandlersLayer.layer(DecisionHandlers.layer)),
    Effect.provide(context),
  );
  const call = <Name extends keyof typeof DecisionToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    scope: McpInvocationContext.McpInvocationScope,
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((chunk) => chunk.at(-1)!),
      Effect.map((last) => ({
        isFailure: last.isFailure,
        result: last.result as Tool.Success<(typeof DecisionToolkit.tools)[Name]>,
      })),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provide(context),
    );
  return { call, delivered };
});

describe("decision toolkit handlers", () => {
  it.effect(
    "submits from the calling thread and tells the agent to use its default when full",
    () =>
      Effect.gen(function* () {
        const { call } = yield* makeHarness(1);
        const first = yield* call("t3_decision_submit", submit, invocation(ASKER));
        expect(first.isFailure).toBe(false);
        expect(first.result).toMatchObject({
          status: "open",
          openCount: 1,
          limit: 1,
          decision: { threadId: ASKER, projectId: "project:mcp-test", defaultOptionId: "wait" },
        });
        const second = yield* call("t3_decision_submit", submit, invocation(ASKER));
        expect(second.result).toMatchObject({
          status: "rejected",
          reason: "queue_full",
          openCount: 1,
          limit: 1,
        });
        expect((second.result as { readonly next: string }).next).toContain("default option");
      }).pipe(Effect.scoped),
  );

  it.effect("needs a thread to submit and refuses read-only clients", () =>
    Effect.gen(function* () {
      const { call } = yield* makeHarness(5);
      const outside = yield* call("t3_decision_submit", submit, invocation(undefined));
      expect(outside.isFailure).toBe(true);
      const readOnly = yield* call(
        "t3_decision",
        { action: "answer", decisionId: "dec_x" as Decision["id"], optionId: "merge" },
        invocation(undefined, "read-only"),
      );
      expect(readOnly.isFailure).toBe(true);
      expect(readOnly.result).toMatchObject({ code: "capability_denied" });
    }).pipe(Effect.scoped),
  );

  it.effect("lists this thread's decisions or all, withdraws, and answers another thread's", () =>
    Effect.gen(function* () {
      const { call, delivered } = yield* makeHarness(5);
      const mine = yield* call("t3_decision_submit", submit, invocation(ASKER));
      yield* call("t3_decision_submit", submit, invocation(LEAD));
      const decisionId = (mine.result as { readonly decision: Decision }).decision.id;

      const own = yield* call("t3_decision", { action: "list" }, invocation(ASKER));
      expect((own.result as DecisionQueueSnapshot).decisions.map((d) => d.threadId)).toEqual([
        ASKER,
      ]);
      const all = yield* call("t3_decision", { action: "list", scope: "all" }, invocation(ASKER));
      expect((all.result as DecisionQueueSnapshot).decisions).toHaveLength(2);

      const withoutOrchestration = yield* call(
        "t3_decision",
        { action: "answer", decisionId, optionId: "merge" },
        invocation(LEAD, "full-access", []),
      );
      expect(withoutOrchestration.result).toMatchObject({ code: "capability_denied" });

      const foreignWithdraw = yield* call(
        "t3_decision",
        { action: "withdraw", decisionId },
        invocation(LEAD),
      );
      expect(foreignWithdraw.isFailure).toBe(true);

      const answered = yield* call(
        "t3_decision",
        { action: "answer", decisionId, optionId: "merge", text: "The user said merge." },
        invocation(LEAD),
      );
      expect(answered.result).toMatchObject({ decision: { status: "answered" } });
      expect(answered.isFailure).toBe(false);
      expect(answered.result).toMatchObject({
        decision: { status: "answered", resolution: { by: "agent", byThreadId: LEAD } },
      });
      expect((yield* Queue.take(delivered)).id).toBe(decisionId);

      const leadDecision = (all.result as DecisionQueueSnapshot).decisions.find(
        (decision) => decision.threadId === LEAD,
      )!;
      const withdrawn = yield* call(
        "t3_decision",
        { action: "withdraw", decisionId: leadDecision.id },
        invocation(LEAD),
      );
      expect(withdrawn.result).toMatchObject({ decision: { status: "withdrawn" } });
    }).pipe(Effect.scoped),
  );
});
