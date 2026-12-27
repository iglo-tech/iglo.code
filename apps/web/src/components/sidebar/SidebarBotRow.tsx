import { markdownPlainText } from "../chat/timelineMinimapItems";
import * as Schema from "effect/Schema";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { ChevronDownIcon } from "lucide-react";
import { Spinner } from "../ui/spinner";
import type { selectWorkingBotThreads } from "../bots/sidebarBots.logic";
import { useState } from "react";
import type { BotRecord, BotCardRecord } from "@t3tools/contracts/bots";
import { Link } from "@tanstack/react-router";
import { useGT, plural, part } from "gt-react";
import { cn } from "~/lib/utils";

export function sidebarBotLinkClass(isActive: boolean) {
  return cn(
    "flex items-center rounded-md px-2.5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    isActive
      ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
      : "hover:bg-sidebar-row-hover",
  );
}

export function SidebarBotRow({
  bot,
  openCards,
  workingThreads,
  selectedCardId,
  searching,
  variant,
  projectDisplayName,
  navigationParent,
  isActive,
  onSelect,
  onRename,
}: {
  bot: BotRecord;
  openCards: readonly BotCardRecord[];
  workingThreads: ReturnType<typeof selectWorkingBotThreads>;
  selectedCardId: string | undefined;
  searching: boolean;
  variant: "flat" | "folder";
  projectDisplayName?: string | null;
  navigationParent?: string | undefined;
  isActive: boolean;
  onSelect?: () => void;
  onRename?: ((bot: BotRecord, name: string) => void) | undefined;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useLocalStorage(
    "iglo-code:sidebar:bot-expanded:" + bot.id,
    true,
    Schema.Boolean,
  );
  const hasChildren = openCards.length + workingThreads.length > 0;
  const [searchExpanded, setSearchExpanded] = useState(true);
  const showChildren = hasChildren && (searching ? searchExpanded : expanded);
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
          <span
            data-bot-row-badge
            className="inline-flex h-3.5 shrink-0 items-center rounded-xs bg-foreground/8 px-1 text-4xs font-semibold leading-none tracking-wide text-muted-foreground"
          >{gt`BOT`}</span>
          <span className="truncate">{bot.name}</span>
          {variant === "flat" && projectDisplayName && (
            <span className="max-w-1/3 truncate text-2xs text-sidebar-muted-foreground">
              {projectDisplayName}
            </span>
          )}
          {openCards.length > 0 && (
            <span className="ms-auto inline-flex h-4 min-w-4 shrink-0 items-center justify-center leading-none rounded-full bg-destructive px-1.5 text-3xs font-semibold text-white tabular-nums">
              {openCards.length}
            </span>
          )}
          {!openCards.length && workingThreads.length > 0 && (
            <span className="ms-auto">
              <Spinner size="xs" />
            </span>
          )}
        </Link>
      </div>
      {showChildren && (
        <ul className={cn("text-xs", variant === "folder" && "ps-6")}>
          {openCards.map((card) => {
            const active = isActive && current === card.id;
            return (
              <li key={card.id} className="relative ps-5">
                <Branch />
                <Link
                  to="/bots/$botId"
                  params={{ botId: bot.id }}
                  search={{ card: card.id }}
                  onClick={onSelect}
                  data-sidebar-row={"bot-card:" + card.id}
                  data-sidebar-parent={"bot:" + bot.id}
                  aria-current={active ? "page" : undefined}
                  className={cn(sidebarBotLinkClass(active), "h-8 gap-2")}
                >
                  <span className={cn("size-1.5 shrink-0 rounded-full", kindColor[card.kind])} />
                  <span className="truncate">{markdownPlainText(card.title)}</span>
                </Link>
              </li>
            );
          })}
          {workingThreads.map(({ thread, activeChildCount: count }) => (
            <li
              key={thread.environmentId + ":" + thread.id}
              className="relative flex h-8 items-center gap-2 ps-7 pe-2 text-sidebar-muted-foreground"
            >
              <Branch />
              <Spinner size="xs" />
              <span className="sr-only">{gt`Working`}</span>
              <span className="truncate">{thread.title}</span>
              {count > 0 && (
                <span className="ms-auto shrink-0 text-2xs">{gt`${plural({ count }, { one: part`${{ count }} subagent`, other: part`${{ count }} subagents` })}`}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
const kindColor = {
  decision: "bg-blue-500",
  question: "bg-violet-500",
  blocker: "bg-amber-500",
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
