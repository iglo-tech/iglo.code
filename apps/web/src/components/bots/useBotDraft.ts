import { type BrowserStorageKey } from "~/browserStorage";
import * as Schema from "effect/Schema";
import { useMessages } from "gt-react";
import { useSyncExternalStore } from "react";
import {
  DraftId,
  useComposerDraftStore,
  useComposerThreadDraft,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
} from "../../composerDraftStore";
import {
  readLocalStorageValue,
  useLocalStorage,
  useUnsavedLocalStorageValue,
  writeLocalStorageValue,
} from "../../hooks/useLocalStorage";
import { releaseAttachmentUpload, releaseDraftAttachment } from "../../lib/attachmentUploadQueue";
import type { BotComposerAttachment } from "../../state/bots";
import { prepareComposerImageFile } from "../chat/composerAttachmentStaging";
import {
  countPreparingComposerImages,
  usePreparingComposerImages,
} from "../chat/preparingComposerImages";
import { changeDraft, Draft, emptyDraft, type Change } from "./botCards.logic";

const stored = Schema.NullOr(Draft);
// A request can outlive the dashboard that started it.
const requests = new Map<string, "sending" | "answered">();

function releaseAttachment(attachment: BotComposerAttachment) {
  releaseDraftAttachment(attachment);
  if (attachment.type === "image") {
    URL.revokeObjectURL(attachment.previewUrl);
  }
}

const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function notify() {
  for (const listener of listeners) listener();
}

export function useBotDraft(
  scope: string | null,
  botId?: string,
  cardId?: string,
  onSent?: () => void,
) {
  const key = `iglo:bot-draft:v1:${JSON.stringify([scope, botId, cardId])}` as const;
  const draftTarget = DraftId.make(key);
  const [value] = useLocalStorage(key, null, stored);
  const unsaved = useUnsavedLocalStorageValue(key);
  const status = useSyncExternalStore(subscribe, () => requests.get(key));
  const m = useMessages();
  const { images, files } = useComposerThreadDraft(draftTarget);
  const preparingImages = usePreparingComposerImages(key);
  const attachments: readonly BotComposerAttachment[] = [...images, ...files];
  const preparing = preparingImages.length > 0;

  const removeFile = (fileId: string) => {
    if (requests.has(key)) return;
    const target = files.find((item) => item.id === fileId);
    if (target) releaseAttachment(target);
    useComposerDraftStore.getState().removeFile(draftTarget, fileId);
  };

  const replaceImageFile = async (imageId: string, file: File) => {
    if (requests.has(key)) return null;
    const prepared = await prepareComposerImageFile(file, m);
    if (!prepared.ok) return null;
    releaseAttachmentUpload(imageId);
    if (!useComposerDraftStore.getState().replaceImageFile(draftTarget, imageId, prepared.file)) {
      return null;
    }
    const updated = useComposerDraftStore
      .getState()
      .getComposerDraft(draftTarget)
      ?.images.find((item) => item.id === imageId);
    return updated ? { src: updated.previewUrl, file: updated.file } : null;
  };

  const change = (input: Change) => {
    if (!scope || !botId || requests.has(key)) return;
    writeLocalStorageValue(
      key,
      (current) => {
        const next = changeDraft(current ?? emptyDraft, input);
        return next.freeText ||
          next.notes.length ||
          next.selectedOptionIds.length ||
          next.forceNewThread
          ? next
          : null;
      },
      null,
      stored,
      { keepRejected: true },
    );
  };

  const submit = <T>(send: (draft: Draft) => Promise<T | null>) =>
    scope && botId
      ? submitDraft(key, draftTarget, value, images, files, cardId, send, onSent)
      : Promise.resolve(null);

  return {
    key,
    draftTarget,
    unsaved: unsaved || attachments.length > 0,
    images,
    files,
    attachments,
    preparingImages,
    removeFile,
    replaceImageFile,
    preparing,
    draft: value ?? emptyDraft,
    change,
    sending: status === "sending",
    answered: status === "answered",
    submit,
  };
}

async function submitDraft<T>(
  key: BrowserStorageKey,
  draftTarget: DraftId,
  value: Draft | null,
  images: readonly ComposerImageAttachment[],
  files: readonly ComposerFileAttachment[],
  cardId: string | undefined,
  send: (draft: Draft) => Promise<T | null>,
  onSent?: () => void,
) {
  const read = () => readLocalStorageValue(key, null, stored);
  const currentDraft = useComposerDraftStore.getState().getComposerDraft(draftTarget);
  const currentImages = currentDraft?.images ?? [];
  const currentFiles = currentDraft?.files ?? [];
  if (
    requests.has(key) ||
    countPreparingComposerImages(key) > 0 ||
    images.length !== currentImages.length ||
    images.some((image, index) => currentImages[index]?.id !== image.id) ||
    files.length !== currentFiles.length ||
    files.some((file, index) => currentFiles[index]?.id !== file.id)
  ) {
    return null;
  }
  const snapshot = read();
  if (JSON.stringify(value) !== JSON.stringify(snapshot)) return null;
  requests.set(key, "sending");
  notify();
  try {
    const result = await send(snapshot ?? emptyDraft);
    if (result && (images.length || files.length)) {
      images.forEach(releaseAttachment);
      files.forEach(releaseAttachment);
      useComposerDraftStore.getState().clearComposerContent(draftTarget);
    }
    if (result && cardId) requests.set(key, "answered");
    if (result && JSON.stringify(read()) === JSON.stringify(snapshot)) {
      writeLocalStorageValue(key, null, null, stored);
      onSent?.();
    }
    return result;
  } finally {
    if (requests.get(key) === "sending") requests.delete(key);
    notify();
  }
}
