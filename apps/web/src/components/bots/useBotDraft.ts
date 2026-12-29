import {
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import * as Schema from "effect/Schema";
import { msg, useMessages } from "gt-react";
import { useSyncExternalStore } from "react";
import type { ComposerImageAttachment } from "../../composerDraftStore";
import {
  readLocalStorageValue,
  useLocalStorage,
  useUnsavedLocalStorageValue,
  writeLocalStorageValue,
} from "../../hooks/useLocalStorage";
import { readResizeImageAttachments } from "../../hooks/useResizeImageAttachments";
import { releaseDraftAttachment } from "../../lib/attachmentUploadQueue";
import { prepareImageForAttachment } from "../../lib/imageCompression";
import { randomUUID } from "../../lib/utils";
import {
  classifyComposerAttachmentFile,
  composerImageDedupKey,
  normalizeComposerImageFileMimeType,
  readComposerImageBytes,
} from "../chat/composerAttachmentFiles";
import { toastManager } from "../ui/toast";
import { changeDraft, Draft, emptyDraft, type Change } from "./botCards.logic";

const stored = Schema.NullOr(Draft);
// A request can outlive the dashboard that started it.
const requests = new Map<string, "sending" | "answered">();
const imagesByKey = new Map<string, readonly ComposerImageAttachment[]>();
const preparing = new Map<string, File[]>();
const noImages: readonly ComposerImageAttachment[] = [];
function release(image: ComposerImageAttachment) {
  releaseDraftAttachment(image);
  URL.revokeObjectURL(image.previewUrl);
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
  const key = "iglo:bot-draft:v1:" + JSON.stringify([scope, botId, cardId]);
  const [value] = useLocalStorage(key, null, stored);
  const unsaved = useUnsavedLocalStorageValue(key);
  const status = useSyncExternalStore(subscribe, () => requests.get(key));
  const m = useMessages();
  const images = useSyncExternalStore(subscribe, () => imagesByKey.get(key) ?? noImages);
  const busy = useSyncExternalStore(subscribe, () => preparing.has(key));
  const addImages = async (files: File[]) => {
    if (!scope || !botId || requests.has(key) || !files.length) return;
    const pending = preparing.get(key);
    if (pending) {
      pending.push(...files);
      return;
    }
    const queue = [...files];
    preparing.set(key, queue);
    notify();
    let error: string | undefined;
    for (const file of queue) {
      const current = imagesByKey.get(key) ?? noImages;
      if (current.length >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
        error = m(
          msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`,
        );
        break;
      }
      if (classifyComposerAttachmentFile(file) !== "image") {
        error = m(
          msg`'${{ name: file.name }}' is not a supported image type. Attach GIF, HEIC, HEIF, JPEG, PNG, or WebP images.`,
        );
        continue;
      }
      const result = await prepareImageForAttachment(
        normalizeComposerImageFileMimeType(file),
        PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
        {
          resize: readResizeImageAttachments(),
        },
      ).catch(() => ({ ok: false, reason: "unreadable" }) as const);
      if (!result.ok) {
        error =
          result.reason === "unreadable"
            ? m(msg`'${{ name: file.name }}' could not be read as an image.`)
            : m(msg`'${{ name: file.name }}' is too large to attach, even after compression.`);
        continue;
      }
      const prepared = result.file;
      await readComposerImageBytes(prepared);
      const image = {
        type: "image" as const,
        id: randomUUID(),
        file: prepared,
        name: prepared.name.trim() || "image",
        mimeType: prepared.type,
        sizeBytes: prepared.size,
      };
      if (current.some((item) => composerImageDedupKey(item) === composerImageDedupKey(image)))
        continue;
      const limit = getProviderAttachmentLimitError([...current, image]);
      if (limit) {
        error = limit;
        continue;
      }
      imagesByKey.set(key, [...current, { ...image, previewUrl: URL.createObjectURL(prepared) }]);
      notify();
    }
    preparing.delete(key);
    notify();
    if (error) toastManager.add({ type: "error", title: error });
  };
  const removeImage = (image: ComposerImageAttachment) => {
    if (requests.has(key) || preparing.has(key)) return;
    release(image);
    const rest = (imagesByKey.get(key) ?? noImages).filter((other) => other.id !== image.id);
    if (rest.length) imagesByKey.set(key, rest);
    else imagesByKey.delete(key);
    notify();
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
    scope && botId ? submitDraft(key, value, images, cardId, send, onSent) : Promise.resolve(null);
  return {
    key,
    unsaved: unsaved || !!images.length,
    images,
    addImages,
    removeImage,
    preparing: busy,
    draft: value ?? emptyDraft,
    change,
    sending: status === "sending",
    answered: status === "answered",
    submit,
  };
}

async function submitDraft<T>(
  key: string,
  value: Draft | null,
  images: readonly ComposerImageAttachment[],
  cardId: string | undefined,
  send: (draft: Draft) => Promise<T | null>,
  onSent?: () => void,
) {
  const read = () => readLocalStorageValue(key, null, stored);
  if (requests.has(key) || preparing.has(key) || images !== (imagesByKey.get(key) ?? noImages))
    return null;
  const snapshot = read();
  if (JSON.stringify(value) !== JSON.stringify(snapshot)) return null;
  requests.set(key, "sending");
  notify();
  try {
    const result = await send(snapshot ?? emptyDraft);
    if (result && images.length) {
      imagesByKey.delete(key);
      images.forEach(release);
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
