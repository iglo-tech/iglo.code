import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect } from "react";

import {
  composerFileNeedsReattach,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { releaseAttachmentUpload, startAttachmentUpload } from "../../lib/attachmentUploadQueue";
import {
  attachmentsToReleaseOnUploadCapabilityLoss,
  fileFitsUploadLimit,
} from "./composerAttachmentFiles";

/**
 * Keeps staged composer attachments uploaded to `environmentId`, releasing uploads
 * when capability drops or a file exceeds the route limit.
 */
export function useComposerDraftUploadSync(input: {
  readonly environmentId: EnvironmentId | null;
  readonly attachmentUploadsCapabilityKnown: boolean;
  readonly supportsAttachmentUploads: boolean;
  readonly canOperateThread: boolean;
  readonly maxFileAttachmentBytes: number | null;
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly files: ReadonlyArray<ComposerFileAttachment>;
  readonly draftTarget?: ComposerThreadTarget;
  readonly onBeforeSync?: () => (() => void) | undefined;
}): void {
  const {
    environmentId,
    attachmentUploadsCapabilityKnown,
    supportsAttachmentUploads,
    canOperateThread,
    maxFileAttachmentBytes,
    images,
    files,
    draftTarget,
    onBeforeSync,
  } = input;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives eager attachment uploads and cleanup as draft files or server capability change
  useEffect(() => {
    const cleanup = onBeforeSync?.();
    if (!environmentId || !attachmentUploadsCapabilityKnown) {
      return cleanup;
    }
    if (!supportsAttachmentUploads) {
      // Reconnect or version skew can hide upload support; retain hydrated uploads.
      for (const attachment of attachmentsToReleaseOnUploadCapabilityLoss([...images, ...files])) {
        releaseAttachmentUpload(attachment.id);
      }
      return cleanup;
    }
    if (!canOperateThread) return cleanup;
    const fitsLimit = (file: ComposerFileAttachment) =>
      fileFitsUploadLimit(file, maxFileAttachmentBytes, environmentId);
    const invalidFiles = files.filter((file) => !fitsLimit(file));
    for (const attachment of attachmentsToReleaseOnUploadCapabilityLoss(invalidFiles)) {
      releaseAttachmentUpload(attachment.id);
    }
    const uploadableFiles = files.filter(fitsLimit);
    for (const attachment of [...images, ...uploadableFiles]) {
      if (attachment.type === "file" && composerFileNeedsReattach(attachment)) {
        continue;
      }
      startAttachmentUpload({
        environmentId,
        image: attachment,
        ...(draftTarget !== undefined ? { draftTarget } : {}),
      });
    }
    return cleanup;
  }, [
    attachmentUploadsCapabilityKnown,
    canOperateThread,
    draftTarget,
    environmentId,
    files,
    images,
    maxFileAttachmentBytes,
    onBeforeSync,
    supportsAttachmentUploads,
  ]);
}
