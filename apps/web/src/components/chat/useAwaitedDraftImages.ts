import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ComposerDraftItem } from "@t3tools/contracts/composerDraft";
import { useEffect, useRef, useState } from "react";

import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { openImageItem } from "../../lib/composerDraftItems";
import { assetEnvironment } from "../../state/assets";
import { readPreparedConnection } from "../../state/session";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { readComposerImageBytes } from "./composerAttachmentFiles";
import { downloadAttachmentBlob } from "./useComposerContextImport";

/**
 * Brings in the images another device added to this draft once it is on screen. Returns the
 * uploads that could not be loaded, and a way to try them again.
 */
export function useAwaitedDraftImages(input: {
  readonly target: ComposerThreadTarget;
  readonly environmentId: EnvironmentId;
  readonly items: ReadonlyArray<ComposerDraftItem>;
  readonly connected: boolean;
}) {
  const { target, environmentId, items, connected } = input;
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, { reportFailure: false });
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const loading = useRef(new Set<string>());
  const [wasConnected, setWasConnected] = useState(connected);
  if (wasConnected !== connected) {
    setWasConnected(connected);
    if (connected) setFailed(new Set());
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- downloads what another device uploaded
  useEffect(() => {
    if (!connected) return;
    const load = async (item: ComposerDraftItem, attachmentId: string) => {
      const connection = readPreparedConnection(environmentId);
      const result = await createAssetUrl({
        environmentId,
        input: { resource: { _tag: "attachment", attachmentId } },
      });
      const url =
        connection && result._tag === "Success"
          ? resolveAssetUrl(connection.httpBaseUrl, result.value.relativeUrl)
          : null;
      const blob = url ? await downloadAttachmentBlob(url) : null;
      const image = blob ? openImageItem(item, environmentId, blob) : null;
      if (!image) return false;
      await readComposerImageBytes(image.file);
      let opened = false;
      useComposerDraftStore.getState().updateContent(target, (draft) => {
        const isItem = ({ contextId, version }: ComposerDraftItem) =>
          contextId === item.contextId && version === item.version;
        if (!draft.awaitedItems.some(isItem)) return draft;
        opened = true;
        return {
          ...draft,
          images: [...draft.images, image],
          awaitedItems: draft.awaitedItems.filter((other) => !isItem(other)),
        };
      });
      if (!opened) URL.revokeObjectURL(image.previewUrl);
      return true;
    };
    for (const item of items) {
      const { kind, attachmentId } = item;
      if (kind !== "image" || !attachmentId) continue;
      if (failed.has(attachmentId) || loading.current.has(attachmentId)) continue;
      loading.current.add(attachmentId);
      void load(item, attachmentId)
        .catch(() => false)
        .then((loaded) => {
          loading.current.delete(attachmentId);
          if (!loaded) setFailed((current) => new Set(current).add(attachmentId));
        });
    }
  }, [connected, createAssetUrl, environmentId, failed, items, target]);

  return {
    failed,
    retry: (attachmentId: string) =>
      setFailed((current) => new Set([...current].filter((id) => id !== attachmentId))),
  };
}
