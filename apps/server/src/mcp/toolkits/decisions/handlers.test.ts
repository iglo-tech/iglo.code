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
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as DecisionHandlers from "./handlers.ts";
import { DecisionToolkit } from "./tools.ts";

const ASKER = ThreadId.make("thread-asker");
const LEAD = ThreadId.make("thread-lead");
/** Runs below full access, so threads at full access are out of its reach. */
const SANDBOXED = ThreadId.make("thread-sandboxed");

const threadCaller = (
  threadId: ThreadId,
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["orchestration"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: {
    threadId,
    providerSessionId: `session-${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

const outsideClient = (
  access: "read-only" | "full-access" = "full-access",
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "client-session-1",
  thread: undefined,
  client: { sessionId: "client-1", label: "CLI", access },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const submit = {
  action: "submit" as const,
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
  const threadsLayer = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) =>
      Effect.succeed(
        McpToolAccessTestkit.liveThreadShell(
          threadId,
          threadId === SANDBOXED ? { runtimeMode: "approval-required" } : {},
        ),
      ),
  });
  const queueLayer = DecisionQueue.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(DecisionQueue.DecisionThreads, {
          deliver: (decision) =>
            Queue.offer(delivered, decision).pipe(Effect.as("delivered" as const)),
          closedState: () => Effect.succeed(null),
          changes: Stream.never,
        }),
        ServerSettings.layerTest({ decisionQueueLimit: limit }),
        SqlitePersistence.layerMemory,
      ),
    ),
  );
  const context = yield* Layer.build(Layer.mergeAll(queueLayer, threadsLayer));
  yield* Effect.flatMap(DecisionQueue.DecisionQueue, (queue) => queue.start()).pipe(
    Effect.provide(context),
  );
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

const idOf = (result: unknown) => (result as { readonly decision: Decision }).decision.id;
const threadsOf = (result: unknown) =>
  (result as DecisionQueueSnapshot).decisions.map((decision) => decision.threadId);

describe("decision toolkit handlers", () => {
  it.effect(
    "submits from the calling thread and tells the agent to use its default when full",
    () =>
      Effect.gen(function* () {
        const { call } = yield* makeHarness(1);
        const first = yield* call("iglo-code_decision", submit, threadCaller(ASKER));
        expect(first.isFailure).toBe(false);
        expect(first.result).toMatchObject({
          status: "open",
          openCount: 1,
          limit: 1,
          decision: { threadId: ASKER, projectId: "project:mcp-test", defaultOptionId: "wait" },
        });
        const second = yield* call("iglo-code_decision", submit, threadCaller(ASKER));
        expect(second.result).toMatchObject({
          status: "rejected",
          reason: "queue_full",
          openCount: 1,
          limit: 1,
        });
        expect((second.result as { readonly next: string }).next).toContain("default option");

        const { question: _question, ...withoutQuestion } = submit;
        const incomplete = yield* call("iglo-code_decision", withoutQuestion, threadCaller(ASKER));
        expect(incomplete.isFailure).toBe(true);
        expect(incomplete.result).toMatchObject({ code: "invalid_request" });
      }).pipe(Effect.scoped),
  );

  it.effect("only the user answers: agents in threads are refused, outside clients answer", () =>
    Effect.gen(function* () {
      const { call, delivered } = yield* makeHarness(5);
      const decisionId = idOf(
        (yield* call("iglo-code_decision", submit, threadCaller(ASKER))).result,
      );

      const byLead = yield* call(
        "iglo-code_decision_queue",
        { action: "answer", decisionId, optionId: "merge" },
        threadCaller(LEAD),
      );
      expect(byLead.isFailure).toBe(true);
      expect(byLead.result).toMatchObject({ code: "capability_denied" });

      const readOnly = yield* call(
        "iglo-code_decision_queue",
        { action: "answer", decisionId, optionId: "merge" },
        outsideClient("read-only"),
      );
      expect(readOnly.result).toMatchObject({ code: "capability_denied" });

      const byUser = yield* call(
        "iglo-code_decision_queue",
        { action: "answer", decisionId, optionId: "merge", text: "Ship it." },
        outsideClient(),
      );
      expect(byUser.isFailure).toBe(false);
      expect(byUser.result).toMatchObject({
        decision: { status: "answered", resolution: { by: "user", optionId: "merge" } },
      });
      expect((yield* Queue.take(delivered)).id).toBe(decisionId);
    }).pipe(Effect.scoped),
  );

  it.effect("needs a calling thread to submit", () =>
    Effect.gen(function* () {
      const { call } = yield* makeHarness(5);
      const outside = yield* call("iglo-code_decision", submit, outsideClient());
      expect(outside.isFailure).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("lists this thread's decisions, or every thread's within the caller's limits", () =>
    Effect.gen(function* () {
      const { call } = yield* makeHarness(5);
      yield* call("iglo-code_decision", submit, threadCaller(ASKER));
      yield* call("iglo-code_decision", submit, threadCaller(LEAD));
      yield* call("iglo-code_decision", submit, threadCaller(SANDBOXED));

      const own = yield* call("iglo-code_decision", { action: "list" }, threadCaller(ASKER));
      expect(threadsOf(own.result)).toEqual([ASKER]);
      const all = yield* call(
        "iglo-code_decision",
        { action: "list", scope: "all" },
        threadCaller(LEAD),
      );
      expect(threadsOf(all.result).toSorted()).toEqual([ASKER, LEAD, SANDBOXED].toSorted());
      const limited = yield* call(
        "iglo-code_decision",
        { action: "list", scope: "all" },
        threadCaller(SANDBOXED),
      );
      expect(threadsOf(limited.result)).toEqual([SANDBOXED]);
      expect((limited.result as DecisionQueueSnapshot).openCount).toBe(3);

      const fromCli = yield* call("iglo-code_decision_queue", { action: "list" }, outsideClient());
      expect(threadsOf(fromCli.result)).toHaveLength(3);
    }).pipe(Effect.scoped),
  );

  it.effect("withdraws only the calling thread's own decision", () =>
    Effect.gen(function* () {
      const { call } = yield* makeHarness(5);
      const decisionId = idOf(
        (yield* call("iglo-code_decision", submit, threadCaller(ASKER))).result,
      );
      const foreign = yield* call(
        "iglo-code_decision",
        { action: "withdraw", decisionId },
        threadCaller(LEAD),
      );
      expect(foreign.isFailure).toBe(true);
      const withdrawn = yield* call(
        "iglo-code_decision",
        { action: "withdraw", decisionId },
        threadCaller(ASKER),
      );
      expect(withdrawn.result).toMatchObject({ decision: { status: "withdrawn" } });
    }).pipe(Effect.scoped),
  );

  it.effect("hides the agent tool while the queue is off, and the answer tool from threads", () =>
    Effect.gen(function* () {
      const visible = (scope: McpInvocationContext.McpInvocationScope) =>
        Effect.sync(() => ({
          agent: McpInvocationContext.hiddenUnlessDecisionQueue(),
          answer: McpInvocationContext.hiddenFromThreads(),
        })).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
      expect(yield* visible(threadCaller(ASKER))).toEqual({ agent: true, answer: false });
      expect(yield* visible({ ...threadCaller(ASKER), decisionQueue: false })).toEqual({
        agent: false,
        answer: false,
      });
      expect(yield* visible(outsideClient())).toEqual({ agent: false, answer: true });
    }),
  );
});
