import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { getClientSettings, updateClientSettings, useClientSettings } from "./useSettings";

export const DEFAULT_RESIZE_IMAGE_ATTACHMENTS = DEFAULT_CLIENT_SETTINGS.resizeImageAttachments;

export function readResizeImageAttachments(): boolean {
  return getClientSettings().resizeImageAttachments;
}

export function useResizeImageAttachments() {
  return [
    useClientSettings((settings) => settings.resizeImageAttachments),
    (resizeImageAttachments: boolean) => void updateClientSettings({ resizeImageAttachments }),
  ] as const;
}
