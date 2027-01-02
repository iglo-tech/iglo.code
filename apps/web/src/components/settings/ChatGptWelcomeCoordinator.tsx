import { useAtomValue } from "@effect/atom-react";
import { usesChatGptSharing } from "@t3tools/shared/usageLimits";
import { T, Var } from "gt-react";
import { environmentPresentations } from "../../state/presentation";
import { providersByEnvironmentIgnoringCheckedAtAtom } from "../../state/server";
import { OpenAI } from "../Icons";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../ui/dialog";
import { dismissNotice, useDismissedNotices } from "../../sharedViewState";
import { ChatGptUsageButton } from "./ChatGptUsageButton";

export function ChatGptWelcomeCoordinator() {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const providersByEnvironment = useAtomValue(providersByEnvironmentIgnoringCheckedAtAtom);
  const dismissed = useDismissedNotices();
  const profiles = [...presentations].flatMap(([environmentId, presentation]) =>
    presentation.connection.phase !== "connected"
      ? []
      : (providersByEnvironment.get(environmentId) ?? [])
          .filter(usesChatGptSharing)
          .map((provider) => ({
            key: `chatgpt-sharing:${JSON.stringify([
              environmentId,
              provider.instanceId,
              provider.auth.profileId ?? provider.auth.email ?? "default",
            ])}`,
            environmentLabel: presentation.entry.target.label,
            providerName: provider.displayName ?? "Codex",
          })),
  );
  const next = dismissed ? profiles.find((profile) => !dismissed[profile.key]) : undefined;
  const dismiss = () => {
    if (next) dismissNotice(next.key);
  };
  return (
    <Dialog
      open={next !== undefined}
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <OpenAI className="mb-2 size-8" aria-hidden="true" />
          <DialogTitle>
            <T>Your ChatGPT plan is connected</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Eligible usage in iglo.code uses your ChatGPT plan. Manage your shared usage and any
              credit settings in ChatGPT.
            </T>
          </DialogDescription>
          <p className="text-xs text-muted-foreground">
            <T>
              <Var>{next?.providerName}</Var> on <Var>{next?.environmentLabel}</Var>
            </T>
          </p>
        </DialogHeader>
        <DialogFooter>
          <ChatGptUsageButton />
          <Button onClick={dismiss}>
            <T>Continue</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
