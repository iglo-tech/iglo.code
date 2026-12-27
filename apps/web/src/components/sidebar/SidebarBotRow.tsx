import { useState } from "react";
import type { BotRecord } from "@t3tools/contracts/bots";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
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
  variant,
  projectDisplayName,
  navigationParent,
  isActive,
  onSelect,
  onRename,
}: {
  bot: BotRecord;
  variant: "flat" | "folder";
  projectDisplayName?: string | null;
  navigationParent?: string | undefined;
  isActive: boolean;
  onSelect?: () => void;
  onRename?: ((bot: BotRecord, name: string) => void) | undefined;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);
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
          sidebarBotLinkClass(isActive),
          "h-9 gap-1.5 py-1 text-sm text-sidebar-foreground",
          variant === "folder" && "ps-9",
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
        {(bot.openCardCount ?? 0) > 0 && (
          <span className="ms-auto inline-flex h-4 min-w-4 shrink-0 items-center justify-center leading-none rounded-full bg-destructive px-1.5 text-3xs font-semibold text-white tabular-nums">
            {bot.openCardCount}
          </span>
        )}
      </Link>
    </li>
  );
}
