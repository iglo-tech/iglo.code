import type { BotRecord } from "@t3tools/contracts/bots";
import { Badge } from "../ui/badge";

import { ChartNoAxesColumnIcon, GiftIcon, ServerIcon, SettingsIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { memo } from "react";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";

import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { hasMcpFailuresAtom } from "../../state/presentation";
import { useWrappedUnopened } from "../../state/wrappedNotice";
import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import {
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebarMobile,
} from "../ui/sidebar";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { readIssueListPreferences } from "../issue/issueListPreferences";
import { IssueGlyph } from "../issue/issuePresentation";
import { useFleetAvailable } from "../fleet/useHostHealth";
import { useUnresponsiveMachineAlert } from "../fleet/useUnresponsiveMachines";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";

function SidebarUtilityItem({
  icon,
  label,
  active = false,
  alert = false,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  active?: boolean;
  /** A red dot on the icon's corner, for something that needs the user. */
  alert?: boolean;
  onClick: () => void;
}) {
  return (
    // Shrinks only when the footer row runs out of room.
    <SidebarMenuItem className="min-w-0 *:max-w-full">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton
            aria-label={label}
            aria-current={active ? "page" : undefined}
            isActive={active}
            onClick={onClick}
            size="icon"
            className="relative"
          >
            {icon}
            {alert ? (
              <span
                aria-hidden="true"
                data-sidebar-alert
                className="absolute top-1.5 right-1.5 size-2 rounded-full bg-destructive ring-2 ring-sidebar"
              />
            ) : null}
          </SidebarMenuButton>
        }
        label={label}
      />
    </SidebarMenuItem>
  );
}

const SidebarUtilityMenu = memo(function SidebarUtilityMenu() {
  const navigate = useNavigate();
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const pathname = useLocation({ select: (location) => location.pathname });
  const hasMcpFailures = useAtomValue(hasMcpFailuresAtom);
  const isWrappedUnopened = useWrappedUnopened();
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
  const fleetAvailable = useFleetAvailable();
  const [hiddenEntries] = useHiddenNavigationEntries();
  const machineUnresponsive = useUnresponsiveMachineAlert();
  const closeMobileSidebar = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
  };
  const handlePullRequestsClick = () => {
    closeMobileSidebar();
    void navigate({
      to: "/pull-requests",
      search: readPullRequestListPreferences(),
    });
  };
  const handleIssuesClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/issues", search: readIssueListPreferences() });
  };
  const handleFleetClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/fleet" });
  };
  const handleSettingsClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/settings" });
  };

  const handleUsageClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/usage" });
  };
  const handleWrappedClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/wrapped" });
  };

  return (
    <SidebarMenu className="flex-row items-center">
      <SidebarUtilityItem
        icon={
          <>
            <SettingsIcon />
            {hasMcpFailures ? (
              <span
                aria-hidden
                className="absolute right-1 top-1 size-2 rounded-full bg-warning ring-2 ring-sidebar"
              />
            ) : null}
          </>
        }
        label={gt`Settings`}
        active={pathname === "/settings" || pathname.startsWith("/settings/")}
        onClick={handleSettingsClick}
      />
      {pullRequestsSupported && !hiddenEntries.includes("pullRequests") ? (
        <SidebarUtilityItem
          icon={<PullRequestGlyph.pullRequest />}
          label={gt`Pull requests`}
          active={pathname === "/pull-requests"}
          onClick={handlePullRequestsClick}
        />
      ) : null}
      {issuesSupported && !hiddenEntries.includes("issues") ? (
        <SidebarUtilityItem
          icon={<IssueGlyph.issue />}
          label={gt({ context: "sidebar link to the list of issues" })`Issues`}
          active={pathname === "/issues"}
          onClick={handleIssuesClick}
        />
      ) : null}
      {fleetAvailable ? (
        <SidebarUtilityItem
          icon={<ServerIcon />}
          alert={machineUnresponsive}
          label={
            machineUnresponsive
              ? gt`Fleet: work is stuck on a machine that stopped responding`
              : gt`Fleet`
          }
          active={pathname === "/fleet"}
          onClick={handleFleetClick}
        />
      ) : null}
      {!hiddenEntries.includes("usage") ? (
        <SidebarUtilityItem
          icon={<ChartNoAxesColumnIcon />}
          label={gt`Usage`}
          active={pathname === "/usage"}
          onClick={handleUsageClick}
        />
      ) : null}
      <SidebarUtilityItem
        icon={
          <>
            <GiftIcon />
            {isWrappedUnopened ? (
              <span
                aria-hidden
                className="absolute right-1 top-1 size-2 rounded-full bg-primary ring-2 ring-sidebar"
              />
            ) : null}
          </>
        }
        label={gt`Wrapped 2026`}
        active={pathname === "/wrapped"}
        onClick={handleWrappedClick}
      />
      <SidebarThreadUndoNotice />
      <SidebarUpdatePill />
    </SidebarMenu>
  );
});

export const SidebarChromeFooter = memo(function SidebarChromeFooter() {
  return (
    <SidebarFooter>
      {/* Half the footer's gap: the icon buttons below already have space above their icons. */}
      <div className="-mb-1 flex flex-col gap-2 empty:hidden">
        <SidebarProviderUpdatePill />
        <SidebarUpdateArchitectureWarning />
      </div>
      <SidebarUtilityMenu />
    </SidebarFooter>
  );
});

export function SidebarPanel({
  bots,
  children,
}: {
  bots: readonly BotRecord[] | null;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-1 min-w-0 h-full flex-col overflow-hidden">
      {bots ? <SidebarBots bots={bots} /> : children}
      <SidebarChromeFooter />
    </div>
  );
}
function SidebarBots({ bots }: { bots: readonly BotRecord[] }) {
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const close = () => {
    if (isMobile) setOpenMobile(false);
  };
  const row =
    "flex min-w-0 items-center gap-2 rounded-md px-3 py-2 hover:bg-sidebar-row-hover data-[status=active]:bg-sidebar-row-active";
  return (
    <nav className="flex-1 overflow-y-auto p-2 text-sm" aria-label={gt`Bots`}>
      <Link
        to="/bots"
        activeOptions={{ exact: true }}
        className={row}
        onClick={close}
      >{gt`All Bots`}</Link>
      {bots.map((bot) => (
        <Link
          className={row}
          key={bot.id}
          to="/bots/$botId"
          params={{ botId: bot.id }}
          onClick={close}
        >
          <span className="flex-1 truncate">{bot.name}</span>
          <Badge variant="secondary">{bot.openCardCount ?? 0}</Badge>
        </Link>
      ))}
    </nav>
  );
}
