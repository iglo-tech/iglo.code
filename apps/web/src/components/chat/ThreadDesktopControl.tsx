import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadDesktop, ThreadDesktopControl as Control } from "@t3tools/contracts/rpc";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { ExternalLinkIcon, MonitorIcon, MonitorUpIcon, SquareIcon } from "lucide-react";
import { use, useState } from "react";
import { serverEnvironment } from "~/state/server";
import { controlThreadDesktop, watchThreadDesktop } from "~/state/threadDesktop";
import { useAtomCommand } from "~/state/use-atom-command";
import { HiddenThreadContext } from "./backgroundThread";
import { environmentPresentations } from "~/state/presentation";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";

export function ThreadDesktopControl({ threadRef }: { threadRef: ScopedThreadRef }) {
  const { environmentId } = threadRef;
  const hidden = use(HiddenThreadContext);
  const online = useAtomValue(
    environmentPresentations.presentationsAtom,
    (items) => items.get(environmentId)?.connection.phase === "connected",
  );
  const permitted = useAtomValue(controlThreadDesktop.permissionAtom(environmentId));
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.threadDesktop === true,
  );
  return !hidden && online && permitted && supported ? (
    <DesktopSubscription threadRef={threadRef} />
  ) : null;
}

function DesktopSubscription({ threadRef }: { threadRef: ScopedThreadRef }) {
  const { environmentId, threadId } = threadRef;
  const result = useAtomValue(watchThreadDesktop({ environmentId, input: { threadId } }));
  return AsyncResult.isSuccess(result) && result.value ? (
    <div className="flex max-sm:mr-3">
      <DesktopActions key={result.value.sessionId} threadRef={threadRef} desktop={result.value} />
    </div>
  ) : null;
}

function DesktopActions({
  threadRef,
  desktop,
}: {
  threadRef: ScopedThreadRef;
  desktop: ThreadDesktop;
}) {
  const gt = useGT();
  const control = useAtomCommand(controlThreadDesktop, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const { viewer, sessionId, watchId, url, sharedX11 } = desktop;
  const sharing = viewer === "sharing" || viewer === "starting";
  const send = async (action: Control["action"]) => {
    setPending(true);
    setFailed(false);
    const result = await control({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, sessionId, watchId, action },
    });
    setFailed(result._tag !== "Success" || !result.value);
    setPending(false);
  };
  const title = sharing ? gt`Sharing desktop` : gt`Private desktop`;
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            size="compact"
            variant={sharing ? "warning-outline" : "outline"}
            aria-label={title}
          />
        }
      >
        {sharing ? <MonitorUpIcon /> : <MonitorIcon />}
        <span className="hidden @2xl:inline">{title}</span>
      </PopoverTrigger>
      <PopoverPopup align="end" width="md">
        <div className="flex flex-col gap-3 text-sm">
          <PopoverTitle>{title}</PopoverTitle>
          {viewer === "disabled" ? (
            <p>{gt`Remote access is disabled by policy.`}</p>
          ) : (
            <p>{gt`Anyone allowed by your Tailscale network can view and control this desktop. Sharing stops when you leave this thread.`}</p>
          )}
          <div role="status" className="empty:hidden">
            {failed || viewer === "failed" ? (
              <p className="text-destructive-foreground">{gt`Could not verify the viewer. Check TailRemote and Tailscale.`}</p>
            ) : viewer === "starting" ? (
              gt`Verifying viewer…`
            ) : viewer === "busy" ? (
              gt`The viewer is busy. Try again later.`
            ) : null}
          </div>
          {viewer === "sharing" && url && (
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-2 text-primary underline underline-offset-2"
            >
              <ExternalLinkIcon className="size-4 shrink-0" />
              <span className="break-all" dir="ltr">
                {url}
              </span>
            </a>
          )}
          {sharedX11 && (
            <p className="text-xs text-muted-foreground">{gt`The shared X11 display is separate and stays connected.`}</p>
          )}
          <div className="flex flex-wrap justify-end gap-2 border-t pt-3">
            <Button
              size="sm"
              variant="ghost-destructive"
              disabled={pending}
              onClick={() => send("close")}
            >{gt`Close desktop`}</Button>
            {sharing ? (
              <Button
                size="sm"
                variant="destructive"
                disabled={pending}
                onClick={() => send("stop")}
              >
                <SquareIcon />
                {gt`Stop sharing`}
              </Button>
            ) : (
              viewer !== "disabled" && (
                <Button
                  size="sm"
                  disabled={pending}
                  onClick={() => send("share")}
                >{gt`Share via Tailscale`}</Button>
              )
            )}
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
