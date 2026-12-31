import { useAtomValue } from "@effect/atom-react";
import { peerLinkStatusText } from "@t3tools/client-runtime/link-form";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import {
  isAtomCommandInterrupted,
  atomCommandFailureMessage,
} from "@t3tools/client-runtime/state/runtime";
import { linkUnusableFromPage, peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import * as DateTime from "effect/DateTime";
import { getMessages, part, plural, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { flushSync } from "react-dom";
import { cn } from "../../lib/utils";
import { textDirection } from "../../textDirection";

import { requestConfirmDialog } from "~/confirmDialog";
import { useEnvironment } from "~/state/environments";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useSearchableSetting } from "./settingsSearch";

// Console log labels for the atom commands.
const UNLINK_COMMAND_LABEL = "unlink environment";
const CHECK_COMMAND_LABEL = "check environment link";

const failureToast = (title: string, description: string) =>
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description,
    }),
  );

/** A machine that links to its short-lived VMs has thousands of links, too many rows to draw at once. */
const LINKS_PER_PAGE = 100;

export function LinkedEnvironmentsSettings({
  environmentId,
  environmentLabel,
  isSearchTarget,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly isSearchTarget: boolean;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const links = useEnvironmentQuery(
    peerLinkEnvironment.list({ environmentId, input: {} }),
    useMessages(),
  );
  // Links made outside this client bump nothing the shared list reads, so showing the panel
  // asks again. Listing probes every linked environment, too costly for a timer nobody asked for.
  // A list still loading counts as read now, so the next return to the window asks again.
  useLiveRefresh(
    () => {
      if (!links.isPending) links.refresh();
    },
    {
      key: `linked-environments:${environmentId}`,
      intervalMs: null,
      refreshOnShow: true,
    },
  );
  const [shown, setShown] = useState(LINKS_PER_PAGE);
  const search = searchableSetting("linked-environments");
  return (
    <SettingsSection
      {...(isSearchTarget ? { id: search.id } : {})}
      title={
        environmentLabel === null ? (
          search.title
        ) : (
          <>
            {search.title}
            {" · "}
            <span dir={textDirection(environmentLabel)}>{environmentLabel}</span>
          </>
        )
      }
    >
      {links.error ? (
        <SettingsRow title={gt`Could not load linked environments`} description={links.error} />
      ) : !links.data ? (
        <SettingsRow title={gt`Loading linked environments…`} role="status" />
      ) : links.data.links.length === 0 ? (
        <SettingsRow
          title={gt`No linked environments`}
          description={gt`Connect another machine running iglo.code, such as a VPS, so agents here can launch and drive threads there.`}
        />
      ) : (
        <>
          {links.data.links.slice(0, shown).map((link) => (
            <LinkedEnvironmentRow
              key={link.environmentId}
              environmentId={environmentId}
              link={link}
            />
          ))}
          {links.data.links.length > shown ? (
            <div className={cn(ITEM_ROW_CLASSNAME, "grid")}>
              <Button
                size="sm"
                variant="outline"
                onClick={(event) => {
                  const lastRow = event.currentTarget.parentElement?.previousElementSibling;
                  flushSync(() => setShown(shown + LINKS_PER_PAGE));
                  // The new rows are before the button, so without this Tab would skip them.
                  const firstNewRow = lastRow?.nextElementSibling;
                  if (firstNewRow instanceof HTMLElement) firstNewRow.focus();
                }}
              >
                {gt`${plural(
                  { count: links.data.links.length - shown },
                  {
                    one: part`Show more (${{ count: links.data.links.length - shown }} left)`,
                    other: part`Show more (${{ count: links.data.links.length - shown }} left)`,
                  },
                )}`}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </SettingsSection>
  );
}

function LinkedEnvironmentRow({
  environmentId,
  link,
}: {
  readonly environmentId: EnvironmentId;
  readonly link: PeerLinkSummary;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMinute = useNowMinute();
  const health = peerLinkHealth(link, DateTime.makeUnsafe(nowMinute));
  const canUnlink = useAtomValue(peerLinkEnvironment.unlink.permissionAtom(environmentId));
  const { busy, forget } = useForgetPeerLink(environmentId, link);
  const checking = useCheckPeerLink(environmentId, link);
  const status = peerLinkStatusText(health, m);
  return (
    <div className={ITEM_ROW_CLASSNAME} tabIndex={-1}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-5 items-center gap-1.5">
            <ConnectionStatusDot
              tooltipText={status}
              dotClassName={
                health.kind === "reachable"
                  ? health.expiresInDays === null
                    ? "bg-success"
                    : "bg-warning"
                  : health.kind === "expired" || health.kind === "failing"
                    ? "bg-destructive"
                    : "bg-muted-foreground/30"
              }
              pingClassName={null}
            />
            <h3 className="text-sm font-medium text-foreground" dir={textDirection(link.label)}>
              {link.label}
            </h3>
          </div>
          <p className="text-xs text-muted-foreground">
            {link.access === "full-access"
              ? status
              : `${m(accessConfig[link.access].label)} · ${status}`}
          </p>
          <p className="truncate text-xs text-muted-foreground/80">{link.urls.join(", ")}</p>
          <LinkUnusableFromPageNote link={link} />
        </div>
        {canUnlink || checking.canCheck ? (
          <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
            {checking.canCheck ? (
              <Button
                size="xs"
                variant="outline"
                disabled={checking.busy}
                onClick={() => void checking.check()}
              >
                {checking.busy ? gt`Checking…` : gt`Check now`}
              </Button>
            ) : null}
            {canUnlink ? (
              <Button
                size="xs"
                variant="destructive-outline"
                disabled={busy}
                onClick={() => void forget()}
              >
                {busy ? gt`Forgetting…` : gt`Forget`}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** Checks `link` from `environmentId` now; the list shows what came of it. */
export function useCheckPeerLink(environmentId: EnvironmentId, link: PeerLinkSummary) {
  const gt = useGT();
  const run = useAtomCommand(peerLinkEnvironment.check, { label: CHECK_COMMAND_LABEL });
  const canCheck = useAtomValue(peerLinkEnvironment.check.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);
  const check = async () => {
    setBusy(true);
    const result = await run({ environmentId, input: { environmentId: link.environmentId } });
    setBusy(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      failureToast(
        gt`Could not check the link`,
        atomCommandFailureMessage(result, await getMessages()),
      );
    }
  };
  return { canCheck, busy, check };
}

/** Says when this page cannot open any of a link's addresses, which hides that machine here. */
export function LinkUnusableFromPageNote({ link }: { readonly link: PeerLinkSummary }) {
  const gt = useGT();
  // A machine this browser reaches on a route of its own shows here anyway.
  const connected = useEnvironment(link.environmentId)?.connection.phase === "connected";
  if (
    connected ||
    typeof window === "undefined" ||
    !linkUnusableFromPage(link, window.location.protocol)
  ) {
    return null;
  }
  return (
    <p className="text-xs text-warning">
      {gt`This page uses https, so this browser cannot open ${{ label: link.label }}'s plain-http addresses, and its projects do not show here. Serve ${{ label: link.label }} over https (Tailscale Serve), then check the link.`}
    </p>
  );
}

/** Forgets `link` from `environmentId` after the user confirms. */
export function useForgetPeerLink(environmentId: EnvironmentId, link: PeerLinkSummary) {
  const gt = useGT();
  const unlink = useAtomCommand(peerLinkEnvironment.unlink, { label: UNLINK_COMMAND_LABEL });
  const [busy, setBusy] = useState(false);
  const forget = async () => {
    const confirmed = await (requestConfirmDialog(
      gt`Forget ${{ label: link.label }}? Agents here stop working there, their session on ${{ label: link.label }} ends too if it answers, and devices that joined ${{ label: link.label }} through this link leave it.`,
      { variant: "destructive" },
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    setBusy(true);
    const result = await unlink({ environmentId, input: { environmentId: link.environmentId } });
    setBusy(false);
    if (result._tag === "Success") {
      if (result.value.removed && result.value.endedThere !== true) {
        toastManager.add({
          type: "warning",
          title: gt`${{ label: link.label }} did not answer`,
          description: gt`Revoke "iglo.code · …" in ${{ label: link.label }}'s Sharing & access to end the session there too.`,
        });
      }
    } else if (!isAtomCommandInterrupted(result)) {
      failureToast(
        gt`Could not forget the link`,
        atomCommandFailureMessage(result, await getMessages()),
      );
    }
  };
  return { busy, forget };
}
