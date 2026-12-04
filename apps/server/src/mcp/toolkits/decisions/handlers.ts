import {
  type DecisionQueueError,
  type DecisionQueueSnapshot,
  OrchestratorMcpFailure,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import * as DecisionQueue from "../../../decisions/DecisionQueue.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertTargetWithinLimits, loadCaller, unavailable } from "../../threadAccess.ts";
import { DecisionToolkit } from "./tools.ts";

const toFailure = (error: DecisionQueueError) =>
  new OrchestratorMcpFailure({
    code: error.code === "storage" ? "orchestration_error" : "invalid_request",
    message: error.message,
  });

const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `\`${name}\` is required for this action.`,
        }),
      )
    : Effect.succeed(value);

const callingThread = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const caller = yield* McpInvocationContext.requireThreadScope(scope, "The decision queue");
  return caller.thread.threadId;
});

/** A listing across threads shows only threads within the caller's mode limits, like a send. */
const visibleToCaller = Effect.fn("DecisionToolkit.visibleToCaller")(function* (
  snapshot: DecisionQueueSnapshot,
) {
  const caller = yield* loadCaller();
  const ids = [...new Set(snapshot.decisions.map((decision) => decision.threadId))];
  const visible = new Set<ThreadId>();
  for (const threadId of ids) {
    if (threadId === caller.scope.thread?.threadId) {
      visible.add(threadId);
      continue;
    }
    const shell = yield* caller.threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
    if (shell === null || shell.deletedAt !== null) continue;
    const within = yield* Effect.exit(assertTargetWithinLimits(caller.limits, shell));
    if (Exit.isSuccess(within)) visible.add(threadId);
  }
  return {
    ...snapshot,
    decisions: snapshot.decisions.filter((decision) => visible.has(decision.threadId)),
  };
});

export const layer = McpToolAccess.toLayer(DecisionToolkit, {
  "iglo-code_decision": McpToolAccess.either(
    (input) => input.action === "list",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const queue = yield* DecisionQueue.DecisionQueue;
        const threadId = yield* callingThread;
        const status = input.status ?? "open";
        if (input.scope === "all") {
          return yield* queue
            .list({ status })
            .pipe(Effect.mapError(toFailure), Effect.flatMap(visibleToCaller));
        }
        return yield* queue.list({ threadId, status }).pipe(Effect.mapError(toFailure));
      }),
    ),
    McpToolAccess.actsAsCaller((input) =>
      Effect.gen(function* () {
        const threadId = yield* callingThread;
        const queue = yield* DecisionQueue.DecisionQueue;
        if (input.action === "withdraw") {
          const decisionId = yield* required(input.decisionId, "decisionId");
          const decision = yield* queue
            .withdraw({ decisionId, threadId })
            .pipe(Effect.mapError(toFailure));
          return { decision };
        }
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const thread = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
        if (thread === null) {
          return yield* new OrchestratorMcpFailure({
            code: "thread_not_found",
            message: "The calling thread was not found.",
          });
        }
        const result = yield* queue
          .submit({
            threadId,
            projectId: thread.projectId,
            question: yield* required(input.question, "question"),
            context: input.context,
            options: yield* required(input.options, "options"),
            recommendedOptionId: yield* required(input.recommendedOptionId, "recommendedOptionId"),
            defaultOptionId: yield* required(input.defaultOptionId, "defaultOptionId"),
            deadlineMinutes: yield* required(input.deadlineMinutes, "deadlineMinutes"),
          })
          .pipe(Effect.mapError(toFailure));
        return result.status === "open"
          ? result
          : {
              ...result,
              next: `The queue already holds ${result.openCount} of ${result.limit} open decisions. Proceed with your default option and say so in your reply, or wait for an open decision to resolve and submit again.`,
            };
      }),
    ),
  ),
  "iglo-code_decision_queue": McpToolAccess.either(
    (input) => input.action === "list",
    McpToolAccess.reads((input) =>
      DecisionQueue.DecisionQueue.pipe(
        Effect.flatMap((queue) => queue.list({ status: input.status ?? "open" })),
        Effect.mapError(toFailure),
        Effect.flatMap(visibleToCaller),
      ),
    ),
    McpToolAccess.writes((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        // Agents never answer: a parent approving its child's question would bypass the user.
        if (scope.thread !== undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "Only the user answers decisions, from the Inbox or their own tools outside a thread.",
          });
        }
        const decisionId = yield* required(input.decisionId, "decisionId");
        const queue = yield* DecisionQueue.DecisionQueue;
        const decision = yield* queue
          .answer({ decisionId, optionId: input.optionId, text: input.text })
          .pipe(Effect.mapError(toFailure));
        return { decision };
      }),
    ),
  ),
});
