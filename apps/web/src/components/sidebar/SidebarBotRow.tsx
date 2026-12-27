import type { BotRecord } from "@t3tools/contracts/bots";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { cn } from "~/lib/utils";

export function SidebarBotRow({
  bot,
  variant,
  projectDisplayName,
  isActive,
  onSelect,
}: {
  bot: BotRecord;
  variant: "flat" | "folder";
  projectDisplayName?: string | null;
  isActive: boolean;
  onSelect?: () => void;
}) {
  const gt = useGT();
  return (
    <li className="min-w-0 list-none">
      <Link
        to="/bots/$botId"
        params={{ botId: bot.id }}
        onClick={onSelect}
        className={cn(
          "flex h-9 items-center gap-1.5 rounded-md px-2.5 py-1 text-sm text-sidebar-foreground",
          variant === "folder" && "ps-9",
          isActive ? "bg-sidebar-row-active" : "hover:bg-sidebar-row-hover",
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
          <span className="ms-auto shrink-0 rounded-full bg-destructive px-1.5 text-3xs font-semibold text-white tabular-nums">
            {bot.openCardCount}
          </span>
        )}
      </Link>
    </li>
  );
}
