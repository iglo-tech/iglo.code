import { useLocation } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ShareIcon, SquarePlusIcon } from "lucide-react";

import { APP_BASE_NAME } from "~/branding";
import { useInstallMethod, useInstallPromptAnswered } from "~/hooks/useInstallApp";
import { useHasSoftwareKeyboard, useSoftwareKeyboardOpen } from "~/hooks/useSoftwareKeyboardOpen";
import { answerInstallPrompt, installApp } from "~/lib/installApp";
import { cn } from "~/lib/utils";
import { isAppModalPage } from "./sidebar/mainAppLocation";
import { Button } from "./ui/button";
import { DIALOG_SURFACE_CLASS } from "./ui/dialog-styles";

/** Not a modal dialog: it sits under the header, away from the composer, and never takes focus. */
export function InstallAppPrompt() {
  const gt = useGT();
  const method = useInstallMethod();
  const answered = useInstallPromptAnswered();
  const isPhoneOrTablet = useHasSoftwareKeyboard();
  const isTyping = useSoftwareKeyboardOpen();
  const inSettings = useLocation({ select: (location) => isAppModalPage(location.pathname) });
  if (method === null || answered || !isPhoneOrTablet || isTyping || inSettings) return null;

  const title = gt`Install ${{ app: APP_BASE_NAME }}`;
  return (
    <section
      aria-label={title}
      className={cn(
        DIALOG_SURFACE_CLASS,
        "fixed inset-x-4 top-[calc(var(--workspace-topbar-height)+1rem)] z-40 ms-auto max-w-90 p-4 text-popover-foreground",
      )}
    >
      <div className="flex items-start gap-3">
        <img src="/apple-touch-icon.png" alt="" className="size-12 shrink-0" />
        <div className="min-w-0">
          <h2 className="font-semibold">{title}</h2>
          <p className="text-sm text-muted-foreground">
            <T>Open it from your home screen, full screen and without browser bars.</T>
          </p>
        </div>
      </div>
      {method === "share-menu" ? (
        <ol className="mt-2 space-y-1 text-sm">
          <li className="flex items-start gap-2">
            <ShareIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span>
              <T>Tap Share. It may be in the ••• menu.</T>
            </span>
          </li>
          <li className="flex items-start gap-2">
            <SquarePlusIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span>
              <T>Choose Add to Home Screen.</T>
            </span>
          </li>
        </ol>
      ) : null}
      <div className="mt-3 flex justify-end gap-2">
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
