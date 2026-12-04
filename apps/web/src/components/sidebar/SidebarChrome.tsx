import { ChartNoAxesColumnIcon, SendIcon, ServerIcon, SettingsIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useGT } from "gt-react";
import { memo } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";

import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import { openForkRouterFor } from "../../state/forkRouter";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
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
    <SidebarMenuItem className="shrink-0">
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
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
  const fleetAvailable = useFleetAvailable();
  const machineUnresponsive = useUnresponsiveMachineAlert();
  const routeTarget = useThreadRouteTarget();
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

  const handleRouterClick = () => {
    closeMobileSidebar();
    openForkRouterFor(routeTarget?.kind === "server" ? routeTarget.threadRef : null);
  };

  const handleUsageClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/usage" });
  };

  return (
    <SidebarMenu className="flex-row items-center">
      <SidebarUtilityItem
        icon={<SettingsIcon />}
        label={gt`Settings`}
        active={pathname === "/settings" || pathname.startsWith("/settings/")}
        onClick={handleSettingsClick}
      />
      {pullRequestsSupported ? (
        <SidebarUtilityItem
          icon={<PullRequestGlyph.pullRequest />}
          label={gt`Pull requests`}
          active={pathname === "/pull-requests"}
          onClick={handlePullRequestsClick}
        />
      ) : null}
      {issuesSupported ? (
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
      <SidebarUtilityItem
        icon={<SendIcon />}
        label={gt`Route a message to an agent`}
        onClick={handleRouterClick}
      />
      <SidebarUtilityItem
        icon={<ChartNoAxesColumnIcon />}
        label={gt`Usage`}
        active={pathname === "/usage"}
        onClick={handleUsageClick}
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
