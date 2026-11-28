import { useAtomValue } from "@effect/atom-react";
import { isProjectFaviconFallbackUrl } from "@t3tools/shared/projectFavicon";
import { useSyncExternalStore } from "react";

import { projectFaviconUrlAtom } from "../../state/assets";
import type { ProjectFaviconProject } from "../ProjectFavicon";
import { dominantImageTint } from "./dominantImageTint";

const SAMPLE_SIZE = 24;

const tintBySrc = new Map<string, string | null>();
const pendingSrcs = new Set<string>();
const listeners = new Set<() => void>();

function settle(src: string, tint: string | null) {
  pendingSrcs.delete(src);
  tintBySrc.set(src, tint);
  for (const listener of listeners) listener();
}

function sample(src: string) {
  if (tintBySrc.has(src) || pendingSrcs.has(src)) return;
  pendingSrcs.add(src);
  const image = new Image();
  image.decoding = "async";
  image.onload = () => {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = SAMPLE_SIZE;
      canvas.height = SAMPLE_SIZE;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) return settle(src, null);
      context.drawImage(image, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
      settle(src, dominantImageTint(context.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data));
    } catch {
      // A cross-origin icon taints the canvas, so it cannot be read.
      settle(src, null);
    }
  };
  image.onerror = () => settle(src, null);
  image.src = src;
}

/**
 * The tint for a project whose icon is an image file: its dominant colour, or null for a grey or
 * unreadable image. Undefined when the project shows no image, so its monogram or chosen icon
 * colour applies.
 */
export function useProjectImageTint(project: ProjectFaviconProject): string | null | undefined {
  const usesImage = project.projectIcon == null;
  const src = useAtomValue(
    projectFaviconUrlAtom({
      environmentId: project.environmentId,
      cwd: project.workspaceRoot,
      faviconPath: project.faviconPath,
    }),
  );
  const imageSrc = usesImage && src && !isProjectFaviconFallbackUrl(src) ? src : null;
  const tint = useSyncExternalStore(
    (listener) => {
      if (imageSrc !== null) sample(imageSrc);
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => (imageSrc === null ? undefined : (tintBySrc.get(imageSrc) ?? null)),
  );
  return tint;
}
