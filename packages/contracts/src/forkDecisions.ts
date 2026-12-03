import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/** Fork: the environment's one queue of decisions agents ask the user to make. */
export const DecisionId = TrimmedNonEmptyString.pipe(Schema.brand("DecisionId"));
export type DecisionId = typeof DecisionId.Type;

export const DEFAULT_DECISION_QUEUE_LIMIT = 5;
export const MAX_DECISION_QUEUE_LIMIT = 50;
export const DecisionQueueLimit = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: MAX_DECISION_QUEUE_LIMIT }),
);

export const MAX_DECISION_OPTIONS = 6;
export const MAX_DECISION_DEADLINE_MINUTES = 7 * 24 * 60;

export const DecisionOptionId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,39}$/));

export const DecisionOption = Schema.Struct({
  id: DecisionOptionId,
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  detail: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
});
export type DecisionOption = typeof DecisionOption.Type;

export const DecisionStatus = Schema.Literals(["open", "answered", "expired", "withdrawn"]);
export type DecisionStatus = typeof DecisionStatus.Type;

export const DecisionResolution = Schema.Struct({
  /**
   * Only the user answers. `deadline`: nobody answered in time, so `optionId` is the default.
   * `submitter`: the asking agent withdrew it. `thread`: its thread was archived or deleted.
   */
  by: Schema.Literals(["user", "deadline", "submitter", "thread"]),
  optionId: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String),
  at: IsoDateTime,
});
export type DecisionResolution = typeof DecisionResolution.Type;

export const Decision = Schema.Struct({
  id: DecisionId,
  threadId: ThreadId,
  projectId: ProjectId,
  question: Schema.String,
  context: Schema.NullOr(Schema.String),
  options: Schema.Array(DecisionOption),
  recommendedOptionId: Schema.String,
  defaultOptionId: Schema.String,
  createdAt: IsoDateTime,
  deadlineAt: IsoDateTime,
  status: DecisionStatus,
  resolution: Schema.NullOr(DecisionResolution),
});
export type Decision = typeof Decision.Type;

export const DecisionQueueSnapshot = Schema.Struct({
  limit: PositiveInt,
  openCount: NonNegativeInt,
  /** Every open decision, then the most recently resolved ones with long text clipped. */
  decisions: Schema.Array(Decision),
});
export type DecisionQueueSnapshot = typeof DecisionQueueSnapshot.Type;

export const DecisionsSubscribeInput = Schema.Struct({});
export type DecisionsSubscribeInput = typeof DecisionsSubscribeInput.Type;

export const MAX_DECISION_ANSWER_TEXT = 4_000;

export const DecisionAnswerInput = Schema.Struct({
  decisionId: DecisionId,
  optionId: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_DECISION_ANSWER_TEXT))),
});
export type DecisionAnswerInput = typeof DecisionAnswerInput.Type;

export const DecisionAnswerResult = Schema.Struct({ decision: Decision });
export type DecisionAnswerResult = typeof DecisionAnswerResult.Type;

export class DecisionQueueError extends Schema.TaggedError<DecisionQueueError>()(
  "DecisionQueueError",
  {
    code: Schema.Literals(["not_found", "not_open", "invalid_request", "disabled", "storage"]),
    message: Schema.String,
    decisionId: Schema.optional(DecisionId),
  },
) {}
