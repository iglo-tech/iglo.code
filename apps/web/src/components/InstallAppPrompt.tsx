import { useRouterState } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ShareIcon, SquarePlusIcon } from "lucide-react";
import { useSyncExternalStore } from "react";

import { APP_BASE_NAME } from "~/branding";
import { useInstallMethod, useInstallPromptAnswered } from "~/hooks/useInstallApp";
import { useHasSoftwareKeyboard } from "~/hooks/useSoftwareKeyboardOpen";
import { isEditableFocused } from "~/lib/editableFocus";
import { answerInstallPrompt, installApp } from "~/lib/installApp";
import { cn } from "~/lib/utils";
import { isAppModalPage } from "./sidebar/mainAppLocation";
import { Button } from "./ui/button";
import { DIALOG_SURFACE_CLASS } from "./ui/dialog-styles";

function subscribeFocus(listener: () => void) {
  document.addEventListener("focusin", listener);
  document.addEventListener("focusout", listener);
  return () => {
    document.removeEventListener("focusin", listener);
    document.removeEventListener("focusout", listener);
  };
}

/**
 * Not a modal dialog: it sits under the header, away from the composer, and never takes focus.
 * Focus says when the user types, since Android resizes the page for its keyboard. On a short screen
 * the composer of a new thread is too close to the header, so only Settings offers the app there.
 */
export function InstallAppPrompt() {
  const gt = useGT();
  const method = useInstallMethod();
  const answered = useInstallPromptAnswered();
  const isPhoneOrTablet = useHasSoftwareKeyboard();
  const isTyping = useSyncExternalStore(
    subscribeFocus,
    () => isEditableFocused(),
    () => false,
  );
  const isOrdinaryPage = useRouterState({
    select: ({ location, matches }) =>
      !isAppModalPage(location.pathname) &&
      !matches.some(
        (match) => match.status === "error" || match.status === "notFound" || match.globalNotFound,
      ),
  });
  if (method === null || answered || !isPhoneOrTablet || isTyping || !isOrdinaryPage) return null;

  const title = gt`Install ${{ app: APP_BASE_NAME }}`;
  return (
    <section
      aria-label={title}
      className={cn(
        DIALOG_SURFACE_CLASS,
        method === "share-menu"
          ? "[@media(max-height:37.5rem)]:hidden"
          : "[@media(max-height:34rem)]:hidden",
        "fixed inset-x-4 top-[calc(var(--workspace-topbar-height)+0.5rem)] z-40 ms-auto max-w-90 p-3 text-popover-foreground",
      )}
    >
      <div className="flex items-start gap-3">
        <img src="/apple-touch-icon.png" alt="" className="size-12 shrink-0" />
        <div className="min-w-0">
          <h2 className="font-semibold">{title}</h2>
          <p className="text-sm text-muted-foreground">
            <T>Open it from your home screen, without browser bars.</T>
          </p>
        </div>
      </div>
      <div className="mt-2 flex items-end justify-end gap-2">
        {method === "share-menu" ? (
          <ol className="min-w-0 flex-1 space-y-1 text-sm">
            <li className="flex items-start gap-2">
              <ShareIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span>
                <T>Tap Share (or ••• first).</T>
              </span>
            </li>
            <li className="flex items-start gap-2">
              <SquarePlusIcon
                className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                aria-hidden
              />
              <span>
                <T>Choose Add to Home Screen.</T>
              </span>
            </li>
          </ol>
        ) : null}
        <Button size="sm" variant="outline" onClick={answerInstallPrompt}>
          <T>Not now</T>
        </Button>
        {method === "prompt" ? (
          <Button size="sm" onClick={installApp}>
            <T>Install</T>
          </Button>
        ) : null}
      </div>
    </section>
  );
}
