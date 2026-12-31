import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import {
  nextPastedTextFileName,
  pastedTextDisposition,
  wouldTextPasteExceedLimit,
} from "@t3tools/client-runtime/text-paste";
import {
  type ChatFileAttachment,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts/chatAttachment";
import { msg } from "gt-react";

import type { ComposerFileAttachment } from "../../composerDraftStore";
import type { MessageResolver } from "../../i18n/messages";
import { getFormattingLocale } from "../../i18n/runtime";
import { readResizeImageAttachments } from "../../hooks/useResizeImageAttachments";
import {
  inheritComposerImageThumbnail,
  prepareImageForAttachment,
} from "../../lib/imageCompression";
import { isMacPlatform, randomUUID } from "../../lib/utils";
import { toastManager } from "../ui/toast";
import {
  clipboardHtmlImageContent,
  clipboardImageNotReady,
  composerFileAttachmentMimeType,
  imagesToAttachBesidePastedText,
  readComposerImageBytes,
  rememberComposerImageSource,
  shouldHandleComposerAttachmentPaste,
} from "./composerAttachmentFiles";
import { splitTransferredFiles } from "./workspaceFileDrop";

export function createComposerFileAttachment(
  file: File,
  source?: ChatFileAttachment["source"],
): ComposerFileAttachment {
  const mimeType = composerFileAttachmentMimeType(file);
  const attachmentFile =
    file.type === mimeType
      ? file
      : new File([file], file.name, { type: mimeType, lastModified: file.lastModified });
  return {
    type: "file",
    id: randomUUID(),
    name: attachmentFile.name.trim() ? attachmentFile.name : "file",
    mimeType,
    sizeBytes: attachmentFile.size,
    file: attachmentFile,
    ...(source ? { source } : {}),
  };
}

export async function prepareComposerImageFile(
  file: File,
  resolve: MessageResolver,
): Promise<
  { readonly ok: true; readonly file: File } | { readonly ok: false; readonly error: string }
> {
  const result = await prepareImageForAttachment(file, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, {
    resize: readResizeImageAttachments(),
  }).catch(() => ({ ok: false, reason: "unreadable" }) as const);
  if (!result.ok) {
    return {
      ok: false,
      error:
        result.reason === "unreadable"
          ? resolve(msg`'${{ name: file.name }}' could not be read as an image.`)
          : resolve(msg`'${{ name: file.name }}' is too large to attach, even after compression.`),
    };
  }
  await inheritComposerImageThumbnail(file, result.file);
  await readComposerImageBytes(result.file);
  rememberComposerImageSource(file, result.file);
  return { ok: true, file: result.file };
}

export type ComposerClipboardPasteDecision =
  | { readonly kind: "unready-image" }
  | {
      readonly kind: "attachments";
      readonly files: File[];
      readonly folders: File[];
    }
  | {
      readonly kind: "text";
      readonly plainText: string;
      readonly imagesBesideText: File[];
    };

export function decideComposerClipboardPaste(input: {
  readonly clipboardData: DataTransfer;
  readonly bypassAutoAttachment: boolean;
  readonly canAttachFiles: boolean;
  readonly hasPastedContext: boolean;
  readonly pastedContextHasFiles: boolean;
}): ComposerClipboardPasteDecision {
  const {
    clipboardData,
    bypassAutoAttachment,
    canAttachFiles,
    hasPastedContext,
    pastedContextHasFiles,
  } = input;
  const { files, folders, unreadyImages } = splitTransferredFiles(clipboardData);
  if (clipboardImageNotReady({ types: clipboardData.types, files, folders, unreadyImages })) {
    return { kind: "unready-image" };
  }
  const plainText = clipboardData.getData("text/plain");
  const attachableFiles = !pastedContextHasFiles && canAttachFiles && files.length > 0;
  const htmlImageContent =
    attachableFiles && plainText.length > 0
      ? clipboardHtmlImageContent(clipboardData.getData("text/html"))
      : "none";
  if (
    folders.length > 0 ||
    (attachableFiles &&
      !hasPastedContext &&
      shouldHandleComposerAttachmentPaste({
        files,
        plainText,
        bypassAutoAttachment,
        htmlIsOnlyImage: htmlImageContent === "only-image",
      }))
  ) {
    return { kind: "attachments", files, folders };
  }
  const imagesBesideText = !pastedContextHasFiles
    ? imagesToAttachBesidePastedText({
        files,
        plainText,
        bypassAutoAttachment,
        // Text that resolved to chips is the message, not the URL a Copy Image puts beside its <img>.
        htmlHasImageAndText:
          htmlImageContent === "image-and-text" ||
          (hasPastedContext && htmlImageContent === "only-image"),
      })
    : [];
  return { kind: "text", plainText, imagesBesideText };
}

export type FoldPastedComposerTextDecision =
  | { readonly action: "inline" }
  | { readonly action: "error"; readonly title: string; readonly description: string }
  | { readonly action: "attach"; readonly file: File };

export function decideFoldPastedComposerText(input: {
  readonly plainText: string;
  readonly bypassAutoAttachment: boolean;
  readonly promptLength: number;
  readonly selection: { readonly start: number; readonly end: number };
  readonly canStageAttachment: boolean;
  readonly fileStagingLimit: number | null;
  readonly existingFileNames: ReadonlyArray<string>;
  readonly resolve: MessageResolver;
}): FoldPastedComposerTextDecision {
  const {
    plainText,
    bypassAutoAttachment,
    promptLength,
    selection,
    canStageAttachment,
    fileStagingLimit,
    existingFileNames,
    resolve,
  } = input;
  const wouldExceedInputLimit = wouldTextPasteExceedLimit({
    valueLength: promptLength,
    selection,
    textLength: plainText.length,
    maxLength: PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  });
  const shouldFold =
    pastedTextDisposition({
      text: plainText,
      bypassAutoAttachment,
      wouldExceedInputLimit,
      canAttach: true,
    }) === "attachment";
  if (!shouldFold) {
    return { action: "inline" };
  }
  if (!canStageAttachment || fileStagingLimit === null) {
    if (!wouldExceedInputLimit) {
      return { action: "inline" };
    }
    return {
      action: "error",
      title: resolve(msg("Pasted text is too large for this message")),
      description: resolve(msg("Remove some text or an attachment, then paste again.")),
    };
  }
  const foldedFileName = nextPastedTextFileName(existingFileNames);
  const foldedFile = new File([plainText], foldedFileName, {
    type: "text/plain;charset=utf-8",
  });
  if (foldedFile.size > fileStagingLimit) {
    if (!wouldExceedInputLimit) return { action: "inline" };
    return {
      action: "error",
      title: resolve(msg("Pasted text is too large to attach")),
      description: resolve(
        msg("Reduce the clipboard contents or save a smaller excerpt as a file."),
      ),
    };
  }
  return { action: "attach", file: foldedFile };
}

export function notifyLargePasteAttached(
  attached: Pick<ComposerFileAttachment, "name" | "sizeBytes">,
  resolve: MessageResolver,
  pasteAsTextShortcutTaken: boolean,
): void {
  const size = formatAttachmentSize(attached.sizeBytes, resolve, getFormattingLocale());
  toastManager.add({
    type: "info",
    title: resolve(msg`Large paste attached as ${{ name: attached.name }}`),
    description: pasteAsTextShortcutTaken
      ? size
      : resolve(
          msg`${{ size }} · Use ${{ shortcut: isMacPlatform(navigator.platform) ? "⌘⇧V" : "Ctrl+Shift+V" }} to keep a large paste inline.`,
        ),
    data: { hideCopyButton: true },
  });
}
