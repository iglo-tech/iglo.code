import { useSyncExternalStore } from "react";

import { browserClientOs } from "../connection/clientMetadata";
import { canPromptInstall, isInstallPromptAnswered, subscribeInstallApp } from "../lib/installApp";
import { useMediaQuery } from "./useMediaQuery";

/**
 * How this browser can install the web app: its own dialog, or by hand from the iOS share menu.
 * In-app browsers on iOS have no such menu, and leave "Safari" out of their user agent.
 */
export function useInstallMethod(): "prompt" | "share-menu" | null {
  const promptReady = useSyncExternalStore(subscribeInstallApp, canPromptInstall, () => false);
  const installed = useMediaQuery("(display-mode: standalone)");
  if (installed) return null;
  if (promptReady) return "prompt";
  return browserClientOs(navigator) === "iOS" && /safari\//i.test(navigator.userAgent)
    ? "share-menu"
    : null;
}

export function useInstallPromptAnswered(): boolean {
  return useSyncExternalStore(subscribeInstallApp, isInstallPromptAnswered, () => true);
}
