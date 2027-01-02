import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { buildThreadRouteParams } from "../../threadRoutes";
import { textDirection } from "~/textDirection";
import { BotCardSnooze, BotCardWakeTime } from "../bots/BotCardSnooze";
import type { useActiveBotCards } from "../../state/bots";
import { Menu, MenuTrigger, MenuPopup } from "../ui/menu";
import { Button } from "../ui/button";
import { plainCardText } from "../bots/botCardText";
import * as Schema from "effect/Schema";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { ChevronDownIcon, EllipsisIcon, CircleAlertIcon, CirclePauseIcon } from "lucide-react";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { selectWorkingBotThreads, WorkerIssue } from "../bots/sidebarBots.logic";
import { useState } from "react";
import type { BotRecord, BotCardRecord } from "@t3tools/contracts/bots";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages, plural, part } from "gt-react";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { cn } from "~/lib/utils";

export function sidebarBotLinkClass(isActive: boolean) {
  return cn(
    "flex items-center rounded-md px-2.5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    isActive
      ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
      : "hover:bg-sidebar-row-hover",
  );
}

function WorkerNotice({ issue, collapsed = false }: { issue: WorkerIssue; collapsed?: boolean }) {
  const gt = useGT();
  const messages = useMessages();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const now = Date.parse(useNowMinute() + ":00.000Z");
  const limited = issue.kind === "limited";
  const reset = issue.resetAt;
  const time =
    reset && Date.parse(reset) > now
      ? formatUpcomingTimestamp(reset, timestampFormat, now, undefined, messages)
      : null;
  const available =
    limited &&
    issue.thread.limitRecovery?.live === "cleared" &&
    issue.thread.limitRecovery.runId === issue.thread.latestRun?.runId;
  const paused = time !== null || issue.thread.delegateQuotaPaused;
  const Icon = paused ? CirclePauseIcon : CircleAlertIcon;
  const label = available
    ? gt`Usage available again`
    : time
      ? gt`Usage limit resets ${{ time }}`
      : !limited
        ? gt({ context: "thread status" })`Failed`
        : paused
          ? gt`Usage limit reached`
          : gt`Failed · usage limit`;
  const notice = (
    <span
      className={cn(
        "flex items-center gap-2",
        available
          ? "text-sidebar-muted-foreground"
          : paused
            ? "text-warning-foreground"
            : "text-error-foreground",
      )}
    >
      <Icon aria-hidden className="size-3 shrink-0" />
      <span className={collapsed ? "sr-only" : "text-2xs tabular-nums"}>{label}</span>
    </span>
  );
  if (!collapsed) return notice;
  return (
    <Tooltip>
      <TooltipTrigger render={notice} />
      <TooltipPopup side="right">{label}</TooltipPopup>
    </Tooltip>
  );
}

export function SidebarBotRow({
  bot,
  openCards,
  workingThreads,
  activeThreadKey,
  selectedCardId,
  searching,
  variant,
  projectDisplayName,
  navigationParent,
  isActive,
  onSelect,
  onRename,
  setStatus,
}: {
  bot: BotRecord;
  openCards: readonly BotCardRecord[];
  workingThreads: ReturnType<typeof selectWorkingBotThreads>;
  activeThreadKey?: string | null;
  selectedCardId: string | undefined;
  searching: boolean;
  variant: "flat" | "folder";
  projectDisplayName?: string | null;
  navigationParent?: string | undefined;
  isActive: boolean;
  onSelect?: () => void;
  setStatus?: ReturnType<typeof useActiveBotCards>["setStatus"];
  onRename?: ((bot: BotRecord, name: string) => void) | undefined;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useLocalStorage(
    `iglo-code:sidebar:bot-expanded:${bot.id}`,
    true,
    Schema.Boolean,
  );
  const hasChildren = openCards.length + workingThreads.length > 0;
  const [searchExpanded, setSearchExpanded] = useState(true);
  const showChildren = hasChildren && (searching ? searchExpanded : expanded);
  const working = workingThreads.some((row) => row.working);
  const issue =
    workingThreads.find((row) => row.issue?.resetAt)?.issue ??
    workingThreads.find((row) => row.issue)?.issue;
  const current = selectedCardId ?? openCards[0]?.id;
  if (editing)
    return (
      <li className="flex h-9 items-center px-2.5">
        <input
          className="w-full rounded border bg-background px-1 text-sm"
          aria-label={gt`Bot name`}
          defaultValue={bot.name}
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onBlur={(e) => {
            const name = e.currentTarget.value.trim();
            setEditing(false);
            if (name && name !== bot.name) onRename?.(bot, name);
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape") {
              e.currentTarget.value = bot.name;
              e.currentTarget.blur();
            } else if (e.key === "Enter") e.currentTarget.blur();
          }}
        />
      </li>
    );
  return (
    <li className="min-w-0 list-none">
      <div className={cn("flex items-center", variant === "folder" && "ps-6")}>
        {hasChildren ? (
          <button
            type="button"
            className="grid size-6 shrink-0 place-items-center rounded hover:bg-sidebar-row-hover"
            aria-label={bot.name}
            aria-expanded={showChildren}
            onClick={() =>
              searching ? setSearchExpanded(!searchExpanded) : setExpanded(!expanded)
            }
          >
            <ChevronDownIcon className={cn("size-3.5", !showChildren && "-rotate-90")} />
          </button>
        ) : (
          <span className="w-6 shrink-0" />
        )}
        <Link
          to="/bots/$botId"
          data-sidebar-row={`bot:${bot.id}`}
          data-sidebar-parent={navigationParent}
          params={{ botId: bot.id }}
          onClick={onSelect}
          onDoubleClick={() => {
            if (onRename) setEditing(true);
          }}
          className={cn(
            sidebarBotLinkClass(
              isActive && !(showChildren && openCards.some((c) => c.id === current)),
            ),
            "h-9 gap-1.5 py-1 text-sm text-sidebar-foreground",
            "min-w-0 flex-1 ps-1",
          )}
        >
          <BotBadge />
          <span className="truncate">{bot.name}</span>
          {variant === "flat" && projectDisplayName && (
            <span className="max-w-1/3 truncate text-2xs text-sidebar-muted-foreground">
              {projectDisplayName}
            </span>
          )}
          <span className="ms-auto flex shrink-0 items-center gap-1.5">
            {!showChildren && issue && <WorkerNotice issue={issue} collapsed />}
            {openCards.length > 0 ? (
              <span className="inline-flex h-4 min-w-4 items-center justify-center leading-none rounded-full bg-destructive px-1.5 text-3xs font-semibold text-white tabular-nums">
                {openCards.length}
              </span>
            ) : (
              working && <Spinner size="xs" aria-label={gt`Working`} />
            )}
          </span>
        </Link>
      </div>
      {showChildren && (
        <ul className={cn("text-xs", variant === "folder" && "ps-6")}>
          {openCards.map((card) => (
            <SidebarBotCardRow
              key={card.id}
              card={card}
              active={isActive && current === card.id}
              onSelect={onSelect}
              setStatus={setStatus}
            />
          ))}
          {workingThreads.map(({ thread, working, issue, activeChildCount: count }) => {
            const ref = scopeThreadRef(thread.environmentId, thread.id);
            const key = scopedThreadKey(ref);
            const child =
              issue &&
              (issue.thread.environmentId !== thread.environmentId || issue.thread.id !== thread.id)
                ? scopeThreadRef(issue.thread.environmentId, issue.thread.id)
                : null;
            const active = key === activeThreadKey;
            const childActive = child !== null && scopedThreadKey(child) === activeThreadKey;
            return (
              <li key={key} className="relative min-w-0 ps-5 text-sidebar-muted-foreground">
                <Branch />
                <Link
                  to="/$environmentId/$threadId"
                  params={buildThreadRouteParams(ref)}
                  data-sidebar-row={"bot-worker:" + key}
                  data-sidebar-parent={"bot:" + bot.id}
                  aria-current={active ? "page" : undefined}
                  onClick={onSelect}
                  className={cn(
                    sidebarBotLinkClass(active),
                    "min-h-8 flex-col items-stretch justify-center py-1",
                    child && "min-h-6",
                  )}
                >
                  <span className="flex items-center gap-2">
                    {working && (
                      <>
                        <Spinner size="xs" className="shrink-0" aria-hidden />
                        <span className="sr-only">{gt`Working`}</span>
                      </>
                    )}
                    <span className="truncate" dir={textDirection(thread.title)}>
                      {thread.title}
                    </span>
                    {count > 0 && (
                      <span className="ms-auto shrink-0 text-2xs">{gt`${plural({ count }, { one: part`${{ count }} subagent`, other: part`${{ count }} subagents` })}`}</span>
                    )}
                  </span>
                  {issue && !child && <WorkerNotice issue={issue} />}
                </Link>
                {issue && child && (
                  <Link
                    to="/$environmentId/$threadId"
                    params={buildThreadRouteParams(child)}
                    data-sidebar-row={"bot-worker:" + scopedThreadKey(child)}
                    data-sidebar-parent={"bot-worker:" + key}
                    aria-current={childActive ? "page" : undefined}
                    title={issue.thread.title}
                    onClick={onSelect}
                    className={cn(sidebarBotLinkClass(childActive), "min-h-6")}
                  >
                    <WorkerNotice issue={issue} />
                  </Link>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
}
function BotBadge() {
  const gt = useGT();
  return (
    <span
      data-bot-row-badge
      className="inline-flex h-3.5 shrink-0 items-center rounded-xs bg-foreground/8 px-1 text-4xs font-semibold leading-none tracking-wide text-muted-foreground"
    >{gt`BOT`}</span>
  );
}

export function SidebarBotCardRow({
  card,
  active,
  onSelect,
  setStatus,
}: {
  card: BotCardRecord;
  active: boolean;
  onSelect: (() => void) | undefined;
  setStatus: ReturnType<typeof useActiveBotCards>["setStatus"];
}) {
  const gt = useGT();
  const snoozed = card.status === "later";
  const rowId = "bot-card:" + card.id;
  const [busy, setBusy] = useState(false);
  return (
    <li className={cn("group/bot-card relative flex items-center", !snoozed && "ps-5")}>
      {!snoozed && <Branch />}
      <Link
        to="/bots/$botId"
        params={{ botId: card.botId }}
        search={{ card: card.id }}
        onClick={onSelect}
        data-sidebar-row={rowId}
        data-sidebar-parent={snoozed ? "shelf:snoozed" : "bot:" + card.botId}
        aria-current={active ? "page" : undefined}
        className={cn(
          sidebarBotLinkClass(active),
          "min-w-0 flex-1 gap-2",
          snoozed ? "h-9 text-sm" : "h-8",
          snoozed && !active && "text-sidebar-muted-foreground",
          setStatus && (snoozed ? "[@media(hover:none)]:pe-8" : "pe-8"),
        )}
      >
        {snoozed ? (
          <BotBadge />
        ) : (
          <span className={cn("size-1.5 shrink-0 rounded-full", kindColor[card.kind])} />
        )}
        <span className="truncate">{plainCardText(card.title)}</span>
        {snoozed && (
          <span
            className={cn(
              "ms-auto flex",
              setStatus &&
                "group-hover/bot-card:opacity-0 group-has-[button:focus-visible]/bot-card:opacity-0 group-has-[[data-popup-open]]/bot-card:opacity-0",
            )}
          >
            <BotCardWakeTime card={card} />
          </span>
        )}
      </Link>
      {setStatus && (
        <div className="absolute end-1 [@media(hover:hover)]:opacity-0 group-hover/bot-card:opacity-100 focus-within:opacity-100 has-[[data-popup-open]]:opacity-100">
          <Menu>
            <MenuTrigger
              disabled={busy}
              data-sidebar-action-for={rowId}
              render={<Button size="icon-xs" variant="ghost" aria-label={gt`More actions`} />}
            >
              <EllipsisIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              <BotCardSnooze
                card={card}
                move={async (input) => {
                  setBusy(true);
                  await setStatus({ cardId: card.id, ...input });
                  setBusy(false);
                }}
              />
            </MenuPopup>
          </Menu>
        </div>
      )}
    </li>
  );
}

const kindColor = {
  decision: "bg-blue-500",
  question: "bg-violet-500",
  blocker: "bg-amber-500",
  reply: "bg-sidebar-muted-foreground",
  done: "bg-emerald-500",
};
function Branch() {
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute start-3 inset-y-0 w-2 text-sidebar-foreground opacity-20 [li:last-child>&_>span:first-child]:hidden"
    >
      <span className="absolute inset-y-0 start-0 border-s border-current" />
      <span className="absolute start-0 top-0 h-1/2 w-full rounded-es border-s border-b border-current" />
    </span>
  );
}
