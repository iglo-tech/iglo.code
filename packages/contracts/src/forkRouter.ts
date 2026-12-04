import * as Schema from "effect/Schema";

import { AgentRoleName } from "./agentRole.ts";
import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/**
 * iglo.code fork: the router behind the one global input. It picks an agent role by the roles'
 * `description`, then a topic (an open thread bound to that role) or a new topic thread.
 */
const FORK_ROUTER_TEXT_MAX_CHARS = 20_000;
export const FORK_ROUTER_DEFAULT_CONFIDENCE_THRESHOLD = 0.7;

const RouterText = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(FORK_ROUTER_TEXT_MAX_CHARS),
);

export const ForkRouterConfidence = Schema.Number.check(
  Schema.isBetween({ minimum: 0, maximum: 1 }),
);

/** Where a routed message goes: an existing topic, or a new topic thread in a role's project. */
export const ForkRouterTarget = Schema.Union([
  Schema.Struct({ type: Schema.Literal("thread"), threadId: ThreadId }),
  Schema.Struct({ type: Schema.Literal("new"), role: AgentRoleName, projectId: ProjectId }),
]);
export type ForkRouterTarget = typeof ForkRouterTarget.Type;

/** explicit: a reply or quote named the topic. classifier: the router chose. choice: the user did. */
export const ForkRouterMethod = Schema.Literals(["explicit", "classifier", "choice"]);
export type ForkRouterMethod = typeof ForkRouterMethod.Type;

/** model: the text generation model ranked topics. lexical: matching words did, with no model. */
export const ForkRouterClassifier = Schema.Literals(["model", "lexical"]);
export type ForkRouterClassifier = typeof ForkRouterClassifier.Type;

export const ForkRouterCandidate = Schema.Struct({
  /** Null only for an explicit reply to a thread that has no role. */
  role: Schema.NullOr(AgentRoleName),
  target: ForkRouterTarget,
  /** The topic's title, or the project's title for a new topic. */
  title: Schema.String,
  projectTitle: Schema.String,
  confidence: ForkRouterConfidence,
});
export type ForkRouterCandidate = typeof ForkRouterCandidate.Type;

export const ForkRouterPreviewInput = Schema.Struct({
  text: RouterText,
  /** An explicit signal: the message replies to this topic. */
  replyTo: Schema.optional(Schema.Struct({ threadId: ThreadId })),
  /**
   * The role the user is working with, if any. A pick of another role is never routed on its
   * own: the user chooses.
   */
  role: Schema.optional(AgentRoleName),
});
export type ForkRouterPreviewInput = typeof ForkRouterPreviewInput.Type;

/**
 * Why the router chose or asks, as a code the client words in the user's language.
 * `role` is the role the router picked or found; `otherRole` the one it conflicts with.
 */
export const ForkRouterReasonCode = Schema.Literals([
  "reply",
  "quote",
  "quote_other_role",
  "no_roles",
  "no_role_fits",
  "unknown_topic",
  "topic_other_role",
  "other_role",
  "no_project",
  "several_projects",
  "below_threshold",
  "new_topic",
  "continues_topic",
  "model_failed",
  "model_unreadable",
]);
export type ForkRouterReasonCode = typeof ForkRouterReasonCode.Type;

export const ForkRouterReason = Schema.Struct({
  code: ForkRouterReasonCode,
  role: Schema.optional(Schema.String),
  otherRole: Schema.optional(Schema.String),
  topic: Schema.optional(Schema.String),
  /** A provider's own error text, for model_failed. */
  detail: Schema.optional(Schema.String),
});
export type ForkRouterReason = typeof ForkRouterReason.Type;

export const ForkRouterPreviewResult = Schema.Struct({
  /** route: send to `candidates[0]` as is. choose: the user picks. unavailable: nothing to route to. */
  decision: Schema.Literals(["route", "choose", "unavailable"]),
  method: Schema.Literals(["explicit", "classifier"]),
  classifier: Schema.optional(ForkRouterClassifier),
  confidence: ForkRouterConfidence,
  threshold: ForkRouterConfidence,
  /** Best first. A choice lists topics and a new topic for each role's project. */
  candidates: Schema.Array(ForkRouterCandidate),
  reason: ForkRouterReason,
});
export type ForkRouterPreviewResult = typeof ForkRouterPreviewResult.Type;

export const ForkRouterRouting = Schema.Struct({
  method: ForkRouterMethod,
  classifier: Schema.optional(ForkRouterClassifier),
  confidence: Schema.optional(ForkRouterConfidence),
});
export type ForkRouterRouting = typeof ForkRouterRouting.Type;

export const ForkRouterSendInput = Schema.Struct({
  text: RouterText,
  target: ForkRouterTarget,
  routing: ForkRouterRouting,
  /** Reuse it when retrying, so a retry never sends twice. Method and confidence are the client's word. */
  messageId: Schema.optional(MessageId),
});
export type ForkRouterSendInput = typeof ForkRouterSendInput.Type;

export const ForkRouterSendResult = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  createdThread: Schema.Boolean,
});
export type ForkRouterSendResult = typeof ForkRouterSendResult.Type;

export const ForkRouterMoveInput = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  target: ForkRouterTarget,
});
export type ForkRouterMoveInput = typeof ForkRouterMoveInput.Type;

export const ForkRouterMoveResult = Schema.Struct({
  ...ForkRouterSendResult.fields,
  /** Attachments stay in the source thread; only the text moves. */
  attachmentsLeft: NonNegativeInt,
});
export type ForkRouterMoveResult = typeof ForkRouterMoveResult.Type;

export const ForkRouterMove = Schema.Struct({
  sourceThreadId: ThreadId,
  sourceMessageId: MessageId,
  targetThreadId: ThreadId,
  targetMessageId: MessageId,
  movedAt: IsoDateTime,
});
export type ForkRouterMove = typeof ForkRouterMove.Type;

export const ForkRouterReadInput = Schema.Union([
  Schema.Struct({ type: Schema.Literal("moves"), threadId: ThreadId }),
  Schema.Struct({
    type: Schema.Literal("stats"),
    since: Schema.optional(IsoDateTime),
    until: Schema.optional(IsoDateTime),
  }),
]);
export type ForkRouterReadInput = typeof ForkRouterReadInput.Type;

/** The §9 measurements of the router over a period. */
export const ForkRouterStats = Schema.Struct({
  since: Schema.NullOr(IsoDateTime),
  until: IsoDateTime,
  routed: Schema.Struct({
    total: NonNegativeInt,
    explicit: NonNegativeInt,
    classifier: NonNegativeInt,
    choice: NonNegativeInt,
    /** Classifier-routed messages the model ranked; the rest were lexical. */
    classifierModel: NonNegativeInt,
  }),
  moved: Schema.Struct({
    total: NonNegativeInt,
    /** Moves of messages the classifier routed on its own. */
    classifierRouted: NonNegativeInt,
  }),
  /** moved.classifierRouted / routed.classifier; null with nothing classifier-routed. */
  classifierMoveRate: Schema.NullOr(Schema.Number),
  threadsCreated: Schema.Struct({
    /** Role-bound topic threads the router created (ids starting `thread:router:`). */
    router: NonNegativeInt,
    /** Role-bound threads a user created any other way: the target is 0. */
    manual: NonNegativeInt,
    /** Up to 20 of the manual ones, newest first. */
    manualThreadIds: Schema.Array(ThreadId),
  }),
});
export type ForkRouterStats = typeof ForkRouterStats.Type;

export const ForkRouterReadResult = Schema.Union([
  Schema.Struct({ type: Schema.Literal("moves"), moves: Schema.Array(ForkRouterMove) }),
  Schema.Struct({ type: Schema.Literal("stats"), stats: ForkRouterStats }),
]);
export type ForkRouterReadResult = typeof ForkRouterReadResult.Type;

export class ForkRouterError extends Schema.TaggedError<ForkRouterError>()("ForkRouterError", {
  message: TrimmedNonEmptyString,
}) {}
