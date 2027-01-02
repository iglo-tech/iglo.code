import { producerIdFromComposerContextId } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ChatAttachmentId,
  PastedTextAttachmentSource,
  SnapShotSource,
} from "@t3tools/contracts/chatAttachment";
import type { ComposerDraftItem } from "@t3tools/contracts/composerDraft";
import {
  type KnownComposerContextRecord,
  KnownComposerContextRecord as KnownContextRecord,
} from "@t3tools/contracts/composerContext";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type {
  AwaitedDraftItem,
  ComposerFileAttachment,
  ComposerImageAttachment,
  ComposerThreadDraftState,
} from "../composerDraftStore";
import {
  previewAnnotationContextId,
  previewAnnotationContextRecord,
  previewAnnotationFromRecord,
  reviewCommentContextId,
  reviewCommentContextRecord,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
  terminalContextRecord,
} from "./composerContextRecords";

const AttachmentData = Schema.Struct({
  name: Schema.NonEmptyString,
  mimeType: Schema.NonEmptyString,
  sizeBytes: Schema.Number,
  imageSource: Schema.optionalKey(SnapShotSource),
  fileSource: Schema.optionalKey(PastedTextAttachmentSource),
});
const decodeAttachmentData = Schema.decodeUnknownOption(AttachmentData);
const decodeContextRecord = Schema.decodeUnknownOption(KnownContextRecord);
const isAttachmentId = Schema.is(ChatAttachmentId);

/** Drops the undefined fields that records may have and JSON cannot. */
const toJson = (value: object): Schema.Json => JSON.parse(JSON.stringify(value));

/** Tells edited words behind one id apart, the same on every device that shows them. */
function textVersion(text: string): string {
  let hash = 0;
  for (let index = 0; index < text.length; index++) {
    hash = (Math.imul(hash, 31) + text.charCodeAt(index)) | 0;
  }
  return `${text.length}:${hash}`;
}

export function draftAttachmentItem(
  attachment: ComposerImageAttachment | ComposerFileAttachment,
  environmentId: EnvironmentId,
): ComposerDraftItem {
  const { type, id, name, mimeType, sizeBytes, uploadedAttachmentId, uploadEnvironmentId } =
    attachment;
  const attachmentId =
    uploadEnvironmentId === environmentId && isAttachmentId(uploadedAttachmentId)
      ? uploadedAttachmentId
      : undefined;
  return {
    contextId: toKindScopedComposerContextId(type, id),
    kind: type,
    label: name,
    version: attachmentId ?? "",
    ...(attachmentId ? { attachmentId } : {}),
    data: toJson({
      name,
      mimeType,
      sizeBytes,
      ...(attachment.type === "image"
        ? { imageSource: attachment.source }
        : { fileSource: attachment.source }),
    }),
  };
}

const recordItem = (record: KnownComposerContextRecord, version = ""): ComposerDraftItem => ({
  contextId: record.contextId,
  kind: record.kind,
  label: record.label,
  version,
  data: toJson(record),
});

/** An upload another server holds is, to this one, not uploaded yet. */
function awaitedItem(
  { uploadEnvironmentId, ...item }: AwaitedDraftItem,
  environmentId: EnvironmentId,
): ComposerDraftItem {
  if (uploadEnvironmentId === undefined || uploadEnvironmentId === environmentId) return item;
  const { attachmentId: _attachmentId, ...rest } = item;
  return { ...rest, version: "" };
}

/** Everything a draft holds beside its text, as other devices get it. */
export function draftItems(
  draft: ComposerThreadDraftState,
  environmentId: EnvironmentId,
): ReadonlyArray<ComposerDraftItem> {
  const imageIds = new Set(draft.images.map(({ id }) => id));
  const items = [
    ...[...draft.images, ...draft.files].map((attachment) =>
      draftAttachmentItem(attachment, environmentId),
    ),
    ...draft.terminalContexts.map((context) => recordItem(terminalContextRecord(context))),
    ...draft.reviewComments.map((comment) => {
      const record = reviewCommentContextRecord(comment);
      return recordItem(record, textVersion(record.text));
    }),
    ...draft.previewAnnotations.map((annotation) => {
      const record = previewAnnotationContextRecord(annotation, {
        screenshotContextId: imageIds.has(annotation.id) ? annotation.id : undefined,
      });
      return recordItem(record, textVersion(record.comment));
    }),
    ...[...draft.threadContexts, ...draft.environmentContexts].map((record) => recordItem(record)),
    ...(draft.replyTo ? [recordItem(draft.replyTo)] : []),
  ];
  const held = new Set(items.map(({ contextId }) => contextId));
  return [
    ...items,
    ...draft.awaitedItems
      .filter(({ contextId }) => !held.has(contextId))
      .map((item) => awaitedItem(item, environmentId)),
  ];
}

/**
 * The draft holding exactly `items`. One this device cannot open yet stays in `awaitedItems`, so
 * it is shown, blocks sending and is not taken for removed.
 */
export function draftWithItems(
  draft: ComposerThreadDraftState,
  items: ReadonlyArray<ComposerDraftItem>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ComposerThreadDraftState {
  const held = new Map<string, string>(
    draftItems(draft, environmentId).map(({ contextId, version }) => [contextId, version]),
  );
  const wanted = new Map<string, string>(
    items.map(({ contextId, version }) => [contextId, version]),
  );
  const stays = (contextId: string) =>
    wanted.has(contextId) && wanted.get(contextId) === held.get(contextId);
  const keep = <A>(list: Array<A>, contextId: (entry: A) => string) =>
    list.every((entry) => stays(contextId(entry)))
      ? list
      : list.filter((entry) => stays(contextId(entry)));
  const attachmentContextId = ({ type, id }: ComposerImageAttachment | ComposerFileAttachment) =>
    toKindScopedComposerContextId(type, id);
  const images = keep(draft.images, attachmentContextId);
  const imageIds = new Set(images.map(({ id }) => id));
  const next: ComposerThreadDraftState = {
    ...draft,
    images,
    files: keep(draft.files, attachmentContextId),
    persistedAttachments:
      images === draft.images
        ? draft.persistedAttachments
        : draft.persistedAttachments.filter(({ id }) => imageIds.has(id)),
    nonPersistedImageIds:
      images === draft.images
        ? draft.nonPersistedImageIds
        : draft.nonPersistedImageIds.filter((id) => imageIds.has(id)),
    terminalContexts: keep(draft.terminalContexts, ({ id }) =>
      toKindScopedComposerContextId("terminal", id),
    ),
    reviewComments: keep(draft.reviewComments, ({ id }) => reviewCommentContextId(id)),
    previewAnnotations: keep(draft.previewAnnotations, ({ id }) => previewAnnotationContextId(id)),
    threadContexts: keep(draft.threadContexts, ({ contextId }) => contextId),
    environmentContexts: keep(draft.environmentContexts, ({ contextId }) => contextId),
    replyTo: draft.replyTo && stays(draft.replyTo.contextId) ? draft.replyTo : null,
    awaitedItems: keep(draft.awaitedItems, ({ contextId }) => contextId),
  };
  const wait = (item: ComposerDraftItem) => {
    next.awaitedItems = [
      ...next.awaitedItems,
      item.attachmentId ? { ...item, uploadEnvironmentId: environmentId } : item,
    ];
  };
  for (const item of items) {
    if (stays(item.contextId)) continue;
    if (item.kind === "image" || item.kind === "file") {
      const file = openFileItem(item, environmentId);
      if (file) next.files = [...next.files, file];
      else wait(item);
      continue;
    }
    const record = Option.getOrUndefined(decodeContextRecord(item.data));
    switch (record?.kind) {
      case "terminal":
        next.terminalContexts = [
          ...next.terminalContexts,
          terminalContextDraftFromRecord(record, threadId),
        ];
        break;
      case "review-comment":
        next.reviewComments = [...next.reviewComments, reviewCommentFromRecord(record)];
        break;
      case "preview-annotation":
        next.previewAnnotations = [...next.previewAnnotations, previewAnnotationFromRecord(record)];
        break;
      case "thread":
        next.threadContexts = [...next.threadContexts, record];
        break;
      case "environment":
        next.environmentContexts = [...next.environmentContexts, record];
        break;
      case "response":
        next.replyTo ??= record;
        break;
      default:
        wait(item);
    }
  }
  return next;
}

/** A file is sent and previewed from its upload, so its bytes are not needed here. */
function openFileItem(
  { contextId, kind, attachmentId, data }: ComposerDraftItem,
  environmentId: EnvironmentId,
): ComposerFileAttachment | null {
  const details = Option.getOrNull(decodeAttachmentData(data));
  if (kind !== "file" || !attachmentId || !details) return null;
  const { name, mimeType, sizeBytes, fileSource } = details;
  return {
    type: "file",
    id: producerIdFromComposerContextId("file", contextId),
    name,
    mimeType,
    sizeBytes,
    file: null,
    uploadedAttachmentId: attachmentId,
    uploadEnvironmentId: environmentId,
    ...(fileSource ? { source: fileSource } : {}),
  };
}

/**
 * An item with its bytes: an image, which is edited, previewed and saved from them, or a file whose
 * draft moved to another server and has to be uploaded there.
 */
export function openDownloadedItem(
  { contextId, kind, attachmentId, uploadEnvironmentId, data }: AwaitedDraftItem,
  environmentId: EnvironmentId,
  blob: Blob,
): ComposerImageAttachment | ComposerFileAttachment | null {
  const details = Option.getOrNull(decodeAttachmentData(data));
  if (!attachmentId || !details) return null;
  const { name, mimeType, imageSource, fileSource } = details;
  const file = new File([blob], name, { type: mimeType });
  const upload =
    (uploadEnvironmentId ?? environmentId) === environmentId
      ? { uploadedAttachmentId: attachmentId, uploadEnvironmentId: environmentId }
      : {};
  if (kind === "file") {
    return {
      type: "file",
      id: producerIdFromComposerContextId("file", contextId),
      name,
      mimeType,
      sizeBytes: file.size,
      file,
      ...upload,
      ...(fileSource ? { source: fileSource } : {}),
    };
  }
  return {
    type: "image",
    id: producerIdFromComposerContextId("image", contextId),
    name,
    mimeType,
    sizeBytes: file.size,
    previewUrl: URL.createObjectURL(file),
    file,
    ...upload,
    ...(imageSource ? { source: imageSource } : {}),
  };
}
