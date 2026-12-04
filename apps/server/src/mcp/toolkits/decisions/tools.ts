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
  Tool.make("iglo-code_decision", {
    ...shared,
    description:
      "iglo.code's decision queue, for a blocking decision while the user is not in this conversation: background, scheduled, or delegated work. When the user is present, ask in chat or with your own ask-user tool instead. submit: a question, 2+ options, a recommendation, a safe default, and a deadline; the answer, or the default at the deadline, arrives later as a message here, so keep doing work that does not depend on it. A `rejected` result means the queue is full: proceed with your default and say so. list: this thread's decisions, or every thread's with `scope: all`. withdraw: retract this thread's open decision when it no longer matters. Only the user answers.",
    parameters: Schema.Struct({
      action: Schema.Literals(["submit", "list", "withdraw"]),
      question: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2_000))),
      context: Schema.optional(
        Schema.String.check(Schema.isMaxLength(4_000)).annotate({
          description: "What the user needs to decide: trade-offs, what you found.",
        }),
      ),
      options: Schema.optional(
        Schema.Array(DecisionOption)
          .check(Schema.isMinLength(2), Schema.isMaxLength(MAX_DECISION_OPTIONS))
          .annotate({ description: "`id`: lowercase slug. `detail`: one-line consequence." }),
      ),
      recommendedOptionId: Schema.optional(Schema.String),
      defaultOptionId: Schema.optional(
        Schema.String.annotate({ description: "Applied if nobody answers by the deadline." }),
      ),
      deadlineMinutes: Schema.optional(
        PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_DECISION_DEADLINE_MINUTES)),
      ),
      scope: Schema.optional(Schema.Literals(["mine", "all"])),
      status: Schema.optional(Schema.Literals(["open", "resolved", "all"])),
      decisionId: Schema.optional(DecisionId),
    }),
    success: Schema.Union([
      DecisionSubmitResult,
      DecisionQueueSnapshot,
      Schema.Struct({ decision: Decision }),
    ]),
  })
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessDecisionQueue),
  Tool.make("iglo-code_decision_queue", {
    ...shared,
    description:
      "The user's decision queue, for the user's own tools outside any thread. list: open and recent decisions. answer: decide an open decision with `optionId` and/or `text`, only as the user told you.",
    parameters: Schema.Struct({
      action: Schema.Literals(["list", "answer"]),
      status: Schema.optional(Schema.Literals(["open", "resolved", "all"])),
      decisionId: Schema.optional(DecisionId),
      optionId: Schema.optional(Schema.String),
      text: Schema.optional(Schema.String.check(Schema.isMaxLength(4_000))),
    }),
    success: Schema.Union([DecisionQueueSnapshot, Schema.Struct({ decision: Decision })]),
  })
    .annotate(Tool.Destructive, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads),
);
