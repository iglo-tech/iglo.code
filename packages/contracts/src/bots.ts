import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  ChatFileAttachment,
  ChatImageAttachment,
  getProviderAttachmentLimitError,
  isProviderSendTurnSupportedImageMimeType,
} from "./chatAttachment.ts";
import {
  EnvironmentId,
  ForwardCompatibleArray,
  ForwardCompatibleNullable,
  RunId,
  ThreadId,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

const optional = Schema.optionalKey;
const text = Schema.NonEmptyString;
export const BotId = text;
export const BotCardId = text;
export const BotCardKind = Schema.Literals(["decision", "question", "blocker", "reply", "done"]);
const isBotCardKind = Schema.is(BotCardKind);
export const ReceivedBotCardKind = text.pipe(
  Schema.decodeTo(
    BotCardKind,
    SchemaTransformation.transform({
      decode: (value): BotCardKind => (isBotCardKind(value) ? value : "reply"),
      encode: (value) => value,
    }),
  ),
);
export const BotCardStatus = Schema.Literals(["open", "later", "answered", "dismissed"]);
export const BotCardSelectionMode = Schema.Literals(["none", "single", "multi"]);
export const BotCardActionKind = Schema.Literals(["explain", "describe", "recommend", "visualize"]);
export const BotModelOverrides = Schema.Struct({
  router: optional(ModelSelection),
  worker: optional(ModelSelection),
});
const version = Schema.Int;
const dates = { createdAt: Schema.Int, updatedAt: Schema.Int };
const nullable = Schema.NullOr(Schema.String);
export const BotRecord = Schema.Struct({
  id: BotId,
  slug: text,
  name: text,
  projectRepo: nullable,
  defaultEnvironmentId: Schema.NullOr(EnvironmentId),
  memoryPath: nullable,
  brief: Schema.String,
  models: ForwardCompatibleNullable(BotModelOverrides),
  archived: Schema.Boolean,
  ...dates,
  openCardCount: optional(Schema.Int),
  laterCardCount: optional(Schema.Int),
});
export const BotTarget = Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId });
export const BotThreadStatus = Schema.Literals(["active", "closed"]);
export const BotThreadInput = Schema.Struct({
  ...BotTarget.fields,
  title: text,
  summary: optional(Schema.String),
  status: optional(BotThreadStatus),
});
export const BotThreadRecord = Schema.Struct({
  ...BotThreadInput.fields,
  id: text,
  botId: BotId,
  summary: Schema.String,
  status: BotThreadStatus,
  ...dates,
});
export const BotCardItem = Schema.Struct({
  id: text.check(Schema.isMaxLength(64)),
  label: text,
  description: optional(Schema.String),
  kind: Schema.Literals(["option", "point"]),
  recommended: optional(Schema.Boolean),
});
export const BotCardAnswer = Schema.Struct({
  selectedOptionIds: optional(Schema.Array(text)),
  itemComments: optional(Schema.Record(Schema.String, Schema.String)),
  freeText: optional(Schema.String),
  action: optional(Schema.Literals(["submit", "ack", "decline"])),
});
export const RunActionInput = Schema.Struct({
  cardId: BotCardId,
  action: BotCardActionKind,
  itemId: optional(text),
});
export const EnrichInput = Schema.Struct({
  ...RunActionInput.fields,
  format: Schema.Literals(["markdown", "html"]),
  content: text,
});
export const BotCardEnrichment = Schema.Struct({
  id: text,
  action: BotCardActionKind,
  itemId: optional(text),
  format: EnrichInput.fields.format,
  content: text,
  createdAt: Schema.Int,
});
const items = Schema.Array(BotCardItem).check(Schema.isMaxLength(30));
export const PostInput = Schema.Struct({
  kind: BotCardKind,
  title: text,
  body: Schema.String,
  items: optional(items),
  selectionMode: optional(BotCardSelectionMode),
  dedupeKey: optional(Schema.String),
  botId: optional(BotId),
});
export const BotCardRecord = Schema.Struct({
  ...PostInput.fields,
  ...BotTarget.fields,
  id: BotCardId,
  botId: BotId,
  kind: ReceivedBotCardKind,
  dedupeKey: nullable,
  verifiedFor: optional(Schema.NullOr(Schema.Int)),
  items: ForwardCompatibleArray(BotCardItem),
  selectionMode: BotCardSelectionMode,
  status: BotCardStatus,
  snoozedAt: optional(Schema.NullOr(Schema.Int)),
  snoozedUntil: optional(Schema.NullOr(Schema.Int)),
  answer: ForwardCompatibleNullable(BotCardAnswer),
  enrichments: ForwardCompatibleArray(BotCardEnrichment),
  ...dates,
});
export const ListInput = Schema.Struct({ includeArchived: optional(Schema.Boolean) });
export const ListResult = Schema.Struct({ version, bots: ForwardCompatibleArray(BotRecord) });
export const UpsertInput = Schema.Struct({
  id: optional(BotId),
  slug: text,
  name: text,
  projectRepo: optional(nullable),
  defaultEnvironmentId: optional(Schema.NullOr(EnvironmentId)),
  memoryPath: optional(nullable),
  brief: optional(Schema.String),
  models: optional(Schema.NullOr(BotModelOverrides)),
});
export const ArchiveInput = Schema.Struct({ id: BotId, archived: Schema.Boolean });
export const BotResult = Schema.Struct({ version, bot: BotRecord });
export const ThreadsResult = Schema.Struct({
  version,
  threads: ForwardCompatibleArray(
    Schema.Struct({
      ...BotThreadRecord.fields,
      lastReportVersion: optional(version),
      runReportVersion: optional(version),
      untaggedReportAt: optional(Schema.NullOr(Schema.Int)),
      runReports: optional(
        ForwardCompatibleArray(Schema.Struct({ runId: Schema.NullOr(RunId), version })),
      ),
    }),
  ),
});
export const ThreadResult = Schema.Struct({ version, thread: BotThreadRecord });
export const CardsInput = Schema.Struct({
  botId: optional(BotId),
  status: optional(Schema.Union([BotCardStatus, Schema.Literal("all")])),
  sinceVersion: optional(version),
});
export const CardsResult = Schema.Struct({
  version,
  unchanged: optional(Schema.Boolean),
  cards: optional(ForwardCompatibleArray(BotCardRecord)),
});
const BotImageAttachment = Schema.Struct({
  ...ChatImageAttachment.fields,
  mimeType: ChatImageAttachment.fields.mimeType.check(
    Schema.makeFilter(isProviderSendTurnSupportedImageMimeType),
  ),
  sizeBytes: ChatImageAttachment.fields.sizeBytes.check(Schema.isGreaterThan(0)),
});
export const BotAttachment = Schema.Union([BotImageAttachment, ChatFileAttachment]);
const attachments = optional(
  Schema.Array(BotAttachment).check(
    Schema.makeFilter((items) => getProviderAttachmentLimitError(items) ?? true),
  ),
);
/** Continues the failed run a stuck-work card names, on the thread's model unless one is picked. */
export const BotCardResume = Schema.Struct({ modelSelection: optional(ModelSelection) });
/** That choice as the thread's own server gets it. */
export const BotRunResume = Schema.Struct({ ...BotCardResume.fields, runId: RunId });
export const AnswerInput = Schema.Struct({
  cardId: BotCardId,
  answer: BotCardAnswer,
  attachments,
  resume: optional(BotCardResume),
});
export const CardResult = Schema.Struct({ version, card: BotCardRecord });
export const PostResult = Schema.Struct({ ...CardResult.fields, created: Schema.Boolean });
export const AnswerResult = Schema.Struct({
  ...CardResult.fields,
  deliveredTo: Schema.NullOr(BotTarget),
});
export const BatchInput = Schema.Struct({ entries: Schema.NonEmptyArray(AnswerInput) });
export const BatchResult = Schema.Struct({ version, results: Schema.Array(AnswerResult) });
export const StatusInput = Schema.Struct({
  cardId: BotCardId,
  status: Schema.Literals(["open", "later", "dismissed"]),
  snoozedUntil: optional(Schema.NullOr(Schema.Int)),
});
export const ActionResult = Schema.Struct({ ...CardResult.fields, enrichment: BotCardEnrichment });
export const IntakeInput = Schema.Struct({
  botId: BotId,
  text: Schema.String,
  attachments,
  forceNewThread: optional(Schema.Boolean),
  targetThread: optional(BotTarget),
}).check(Schema.makeFilter((input) => !!input.text.trim() || !!input.attachments?.length));
export const IntakeResult = Schema.Struct({
  routedTo: Schema.Literals(["existing", "new"]),
  ...BotTarget.fields,
  title: text,
});
export class BotsUnavailableError extends Schema.TaggedError<BotsUnavailableError>()(
  "BotsUnavailableError",
  { message: Schema.String },
) {}
export class BotsError extends Schema.TaggedError<BotsError>()("BotsError", {
  message: Schema.String,
  status: optional(Schema.Int),
}) {}
export type BotId = typeof BotId.Type;
export type BotCardId = typeof BotCardId.Type;
export type BotCardKind = typeof BotCardKind.Type;
export type BotCardStatus = typeof BotCardStatus.Type;
export type BotCardSelectionMode = typeof BotCardSelectionMode.Type;
export type BotCardActionKind = typeof BotCardActionKind.Type;
export type BotModelOverrides = typeof BotModelOverrides.Type;
export type BotRecord = typeof BotRecord.Type;
export type BotTarget = typeof BotTarget.Type;
export type BotThreadStatus = typeof BotThreadStatus.Type;
export type BotThreadInput = typeof BotThreadInput.Type;
export type BotThreadRecord = typeof BotThreadRecord.Type;
export type BotCardItem = typeof BotCardItem.Type;
export type BotCardAnswer = typeof BotCardAnswer.Type;
export type BotCardEnrichment = typeof BotCardEnrichment.Type;
export type BotCardRecord = typeof BotCardRecord.Type;
export type BotAttachment = typeof BotAttachment.Type;
export type BotCardResume = typeof BotCardResume.Type;
export type BotRunResume = typeof BotRunResume.Type;

const STUCK_CARD_KEY = /^stuck(?:-setup@\d+)?:(.+)$/;
/** A failed workspace setup is repeated by the same run, so each failure needs a key of its own. */
export const stuckCardKey = (runId: RunId, setupFailedAt?: number) =>
  `stuck${setupFailedAt === undefined ? "" : `-setup@${setupFailedAt}`}:${runId}`;
/** The failed run a stuck-work card is about; undefined for every other card. */
export const stuckCardRunId = ({ dedupeKey }: Pick<BotCardRecord, "dedupeKey">) => {
  const runId = STUCK_CARD_KEY.exec(dedupeKey ?? "")?.[1];
  return runId === undefined ? undefined : RunId.make(runId);
};
/** No model ran, so the card offers no choice of another one. */
export const isStuckSetupCard = ({ dedupeKey }: Pick<BotCardRecord, "dedupeKey">) =>
  dedupeKey?.startsWith("stuck-setup@") === true;
