import * as Schema from "effect/Schema";

import { ProjectId, ThreadId } from "./baseSchemas.ts";
import { ChatAttachmentId } from "./chatAttachment.ts";
import { ComposerContextId, ComposerContextKind } from "./composerContext.ts";
import { ThreadEnvMode } from "./environment.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ThreadGroup } from "./orchestrationV2.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

/** Longer drafts stay on the device they were typed on. */
export const COMPOSER_DRAFT_MAX_LENGTH = 32_768;

const ComposerDraftText = Schema.String.check(Schema.isMaxLength(COMPOSER_DRAFT_MAX_LENGTH));

/**
 * What an unsent new chat starts with. A field left out follows the project's default, as it does
 * in the client that wrote the draft.
 */
export const ComposerNewChat = Schema.Struct({
  projectId: ProjectId,
  modelSelection: Schema.optionalKey(ModelSelection),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  interactionMode: Schema.optionalKey(ProviderInteractionMode),
  workspace: Schema.optionalKey(
    Schema.Struct({
      mode: ThreadEnvMode,
      /** The new worktree's base; null takes the checkout's current branch. */
      baseBranch: Schema.NullOr(Schema.String),
      startFromOrigin: Schema.optionalKey(Schema.Boolean),
      /** Tracked repositories the new worktree takes, by path. */
      repositories: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
  group: Schema.optionalKey(ThreadGroup),
  captain: Schema.optionalKey(Schema.Literal(true)),
});
export type ComposerNewChat = typeof ComposerNewChat.Type;

/** Drafts whose items encode to more characters stay on the device they were made on. */
export const COMPOSER_DRAFT_MAX_ITEMS_LENGTH = 1_000_000;

/**
 * Something a draft holds beside its text: an image, a file or a context chip. Only the clients
 * read `data`, so a kind one of them does not know survives its edits.
 */
export const ComposerDraftItem = Schema.Struct({
  /** Also names the item's chip in the text. */
  contextId: ComposerContextId,
  kind: ComposerContextKind,
  label: Schema.String,
  /** Changes when the content behind the same id does. */
  version: Schema.String,
  /** The upload the draft keeps alive; absent while only the device that added it has the file. */
  attachmentId: Schema.optionalKey(ChatAttachmentId),
  data: Schema.Json,
});
export type ComposerDraftItem = typeof ComposerDraftItem.Type;

const ComposerDraftItems = Schema.Array(ComposerDraftItem);

/** A thread's unsent message. With neither text nor items it was sent or cleared. */
export const ComposerDraft = Schema.Struct({
  threadId: ThreadId,
  text: ComposerDraftText,
  /** Unique across the server's drafts and never reused; 0 for a thread that never had one. */
  revision: Schema.Int,
  /** Set while `threadId` is only reserved: sending the draft creates the thread. */
  newChat: Schema.optionalKey(ComposerNewChat),
  /** Left out when they are what this subscription last sent, or what the write that saved them had. */
  items: Schema.optionalKey(ComposerDraftItems),
});
export type ComposerDraft = typeof ComposerDraft.Type;

export const ComposerDraftsEvent = Schema.Struct({
  /** Lists every unsent draft, so a thread it leaves out has none. */
  snapshot: Schema.Boolean,
  drafts: Schema.Array(ComposerDraft),
  /** This server keeps items. One without it would save a draft's text and drop its files. */
  keepsItems: Schema.optionalKey(Schema.Literal(true)),
});
export type ComposerDraftsEvent = typeof ComposerDraftsEvent.Type;

export const ComposerDraftWriteInput = Schema.Struct({
  threadId: ThreadId,
  text: ComposerDraftText,
  /** The write applies only while this is still the draft's revision. */
  baseRevision: Schema.Int,
  /** Left out to keep the items the draft has, which older clients do not know about. */
  items: Schema.optionalKey(ComposerDraftItems),
  /** Required to save the first content of a thread that does not exist yet. */
  newChat: Schema.optionalKey(ComposerNewChat),
  /** Names this write, so a later one can ask about it if its reply is lost. */
  writeId: Schema.optionalKey(Schema.String),
  /**
   * Earlier writes of this draft whose reply was lost. If one was saved, this write edits what
   * it saved, even though `baseRevision` is older.
   */
  unanswered: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type ComposerDraftWriteInput = typeof ComposerDraftWriteInput.Type;

export const ComposerDraftWriteResult = Schema.Struct({
  applied: Schema.Boolean,
  /** The draft after the write, or the one that blocked it. */
  draft: ComposerDraft,
  /** The `unanswered` write that was saved, when the draft changed again after it. */
  landed: Schema.optionalKey(Schema.Struct({ writeId: Schema.String, revision: Schema.Int })),
});
export type ComposerDraftWriteResult = typeof ComposerDraftWriteResult.Type;

export class ComposerDraftError extends Schema.TaggedError<ComposerDraftError>()(
  "ComposerDraftError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}
