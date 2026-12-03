import {
  Decision,
  DecisionId,
  DecisionOption,
  DecisionQueueSnapshot,
  MAX_DECISION_DEADLINE_MINUTES,
  MAX_DECISION_OPTIONS,
  NonNegativeInt,
  OrchestratorMcpFailure,
  PositiveInt,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as DecisionQueue from "../../../decisions/DecisionQueue.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    DecisionQueue.DecisionQueue,
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
};

export const DecisionSubmitInput = Schema.Struct({
  question: TrimmedNonEmptyString.check(Schema.isMaxLength(2_000)).annotate({
    description: "One decision, answerable by picking an option.",
  }),
  context: Schema.optional(
    Schema.String.check(Schema.isMaxLength(4_000)).annotate({
      description: "What the user needs to know to decide: trade-offs, what you found.",
    }),
  ),
  options: Schema.Array(DecisionOption)
    .check(Schema.isMinLength(2), Schema.isMaxLength(MAX_DECISION_OPTIONS))
    .annotate({ description: "`id`: lowercase slug. `detail`: optional one-line consequence." }),
  recommendedOptionId: Schema.String.annotate({ description: "The option you recommend." }),
  defaultOptionId: Schema.String.annotate({
    description: "The option applied if nobody answers by the deadline; usually the safest.",
  }),
  deadlineMinutes: PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_DECISION_DEADLINE_MINUTES)),
});

const DecisionSubmitResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("open"),
    decision: Decision,
    openCount: NonNegativeInt,
    limit: PositiveInt,
  }),
  Schema.Struct({
    status: Schema.Literal("rejected"),
    reason: Schema.Literal("queue_full"),
    openCount: NonNegativeInt,
    limit: PositiveInt,
    next: Schema.String,
  }),
]);

export const DecisionToolkit = Toolkit.make(
  Tool.make("t3_decision_submit", {
    ...shared,
    description:
      "Ask the user to make a decision through iglo.code's decision queue instead of asking in chat. Use it when you need the user to choose between options before continuing. Give a recommendation and a safe default. The answer, or the default when the deadline passes, arrives later as a message in this thread, so keep working on anything that does not depend on it. If the queue is full the result is `rejected`: proceed with your default, or wait and submit again later.",
    parameters: DecisionSubmitInput,
    success: DecisionSubmitResult,
  })
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("t3_decision", {
    ...shared,
    description:
      "The decision queue. list: this thread's decisions, or every thread's with `scope: all`. withdraw: retract this thread's open decision by `decisionId` when it no longer matters. answer: decide another thread's open decision for the user with `optionId` and/or `text`; only when the user told you the answer or asked you to decide.",
    parameters: Schema.Struct({
      action: Schema.Literals(["list", "withdraw", "answer"]),
      scope: Schema.optional(Schema.Literals(["mine", "all"])),
      status: Schema.optional(Schema.Literals(["open", "resolved", "all"])),
      decisionId: Schema.optional(DecisionId),
      optionId: Schema.optional(Schema.String),
      text: Schema.optional(Schema.String.check(Schema.isMaxLength(4_000))),
    }),
    success: Schema.Union([DecisionQueueSnapshot, Schema.Struct({ decision: Decision })]),
  }).annotate(Tool.Destructive, true),
);
