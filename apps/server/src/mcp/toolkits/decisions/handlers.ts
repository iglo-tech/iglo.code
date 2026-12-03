import { type DecisionQueueError, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as DecisionQueue from "../../../decisions/DecisionQueue.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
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
          message: `\`${name}\` is required.`,
        }),
      )
    : Effect.succeed(value);

const callingThread = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const caller = yield* McpInvocationContext.requireThreadScope(scope, "The decision queue");
  return caller.thread.threadId;
});

export const layer = McpToolAccess.toLayer(DecisionToolkit, {
  t3_decision_submit: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const threadId = yield* callingThread;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const queue = yield* DecisionQueue.DecisionQueue;
      const thread = yield* threads.getThreadShell(threadId).pipe(
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Unable to read the calling thread.",
            }),
        ),
      );
      if (thread === null) {
        return yield* new OrchestratorMcpFailure({
          code: "thread_not_found",
          message: "The calling thread was not found.",
        });
      }
      const result = yield* queue
        .submit({ ...input, threadId, projectId: thread.projectId })
        .pipe(Effect.mapError(toFailure));
      return result.status === "open"
        ? result
        : {
            ...result,
            next: `The queue already holds ${result.openCount} of ${result.limit} open decisions. Proceed with your default option and say so in your reply, or wait for an open decision to resolve and submit again.`,
          };
    }),
  ),
  t3_decision: McpToolAccess.either(
    (input) => input.action === "list",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const queue = yield* DecisionQueue.DecisionQueue;
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const mine = input.scope !== "all";
        if (mine && scope.thread === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Outside a thread, list with `scope: all`.",
          });
        }
        return yield* queue
          .list({
            ...(mine ? { threadId: scope.thread?.threadId } : {}),
            status: input.status ?? "open",
          })
          .pipe(Effect.mapError(toFailure));
      }),
    ),
    McpToolAccess.either(
      (input) => input.action === "withdraw",
      McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const threadId = yield* callingThread;
          const decisionId = yield* required(input.decisionId, "decisionId");
          const queue = yield* DecisionQueue.DecisionQueue;
          const decision = yield* queue
            .withdraw({ decisionId, threadId })
            .pipe(Effect.mapError(toFailure));
          return { decision };
        }),
      ),
      McpToolAccess.writes((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const decisionId = yield* required(input.decisionId, "decisionId");
          const queue = yield* DecisionQueue.DecisionQueue;
          const decision = yield* queue
            .answer({
              decisionId,
              optionId: input.optionId,
              text: input.text,
              // A client outside any thread acts for the user, as the Inbox does.
              by:
                scope.thread === undefined
                  ? { kind: "user" }
                  : { kind: "agent", threadId: scope.thread.threadId },
            })
            .pipe(Effect.mapError(toFailure));
          return { decision };
        }),
      ),
    ),
  ),
});
