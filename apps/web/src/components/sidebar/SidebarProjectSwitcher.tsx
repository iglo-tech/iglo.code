import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ArchiveIcon, BellIcon, BotIcon, LayersIcon, PinIcon } from "lucide-react";
import { T, useGT, plural, part } from "gt-react";
import { memo } from "react";

import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import type { ProjectIconColor } from "@t3tools/contracts/project";
import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { projectIconColorClassName } from "../../projectIconColors";
import { deriveProjectIdentity } from "../../projectIdentity";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import { useClientSettings } from "../../hooks/useSettings";
import {
  groupSidebarRailThreadsByProject,
  resolveSidebarProjectActivity,
  resolveThreadLastVisitedAt,
  type SidebarThreadIsWorking,
  useSnoozeWakeClock,
} from "../Sidebar.logic";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import { ProjectOfflineLabel } from "../ProjectEnvironmentBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { SidebarTrigger } from "../ui/sidebar";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useProjectImageTint } from "./projectImageTint";
import {
  resolveProjectLastActivity,
  resolveSettledProjectKeys,
  sortProjectsByLastActivity,
} from "./projectSettling";

export interface SidebarProjectSwitcherProps {
  readonly projectGroups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly selectedProjectKeys: ReadonlyArray<string>;
  readonly attentionSelected: boolean;
  readonly attentionCount: number;
  /** The project of each workflow run that asks something, or null while it is unknown. */
  readonly workflowAskProjectKeys: ReadonlyArray<string | null>;
  readonly onSelectAttention: () => void;
  readonly botCount: number;
  readonly botsWorking?: boolean;
  readonly botsSelected: boolean;
  readonly onSelectBots: () => void;
  readonly onSelectAll: () => void;
  readonly onSelectProject: (projectKey: string) => void;
  readonly onToggleProject: (projectKey: string) => void;
  readonly onContextMenu?: (
    project: SidebarProjectSnapshot,
    position: { x: number; y: number },
    source: ContextMenuSource,
    settled: boolean,
  ) => void;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  /** Full thread shells including bot workers, for project recency and auto-settle. */
  readonly activityThreads?: ReadonlyArray<EnvironmentThreadShell>;
  readonly botWorkingProjectKeys?: ReadonlySet<string>;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly isThreadWorking: SidebarThreadIsWorking;
}

/** The colour a project's monogram or icon uses; emoji projects have none. */
function projectTintColor(project: SidebarProjectSnapshot): ProjectIconColor | null {
  const icon = project.projectIcon;
  if (icon?.kind === "monogram" || icon?.kind === "lucide") return icon.color;
  if (icon?.kind === "emoji") return null;
  return deriveProjectIdentity(project.title).color;
}

type ProjectActivity = ReturnType<typeof resolveSidebarProjectActivity>;

export const SidebarProjectSwitcher = memo(function SidebarProjectSwitcher({
  projectGroups,
  selectedProjectKeys,
  attentionSelected,
  attentionCount,
  workflowAskProjectKeys,
  onSelectAttention,
  botCount,
  botsWorking = false,
  botsSelected,
  onSelectBots,
  onSelectAll,
  onSelectProject,
  onToggleProject,
  onContextMenu,
  threads,
  activityThreads,
  botWorkingProjectKeys,
  delegatedUnderParent,
  isThreadWorking,
}: SidebarProjectSwitcherProps) {
  const gt = useGT();
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const snoozeWakeClock = useSnoozeWakeClock(threads);
  const autoSettleAfterDays = useClientSettings((s) => s.sidebarProjectAutoSettleAfterDays);
  const settlements = useClientSettings((s) => s.sidebarProjectSettlements);

  const isAllSelected = selectedProjectKeys.length === 0 && !attentionSelected && !botsSelected;

  const threadsByProjectKey = groupSidebarRailThreadsByProject(
    threads,
    projectGroups,
    delegatedUnderParent,
    new Date(snoozeWakeClock).toISOString(),
  );
  const activityByProjectKey = new Map(
    projectGroups.map((project) => {
      const activity = resolveSidebarProjectActivity(
        (threadsByProjectKey.get(project.projectKey) ?? []).map((thread) => ({
          ...thread,
          lastVisitedAt: resolveThreadLastVisitedAt(
            thread.lastVisitedAt,
            localLastVisitedAtById[
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
            ],
          ),
        })),
        isThreadWorking,
      );
      const asks = workflowAskProjectKeys.filter((key) =>
        project.memberProjects.some(({ environmentId, id }) => key === `${environmentId}:${id}`),
      ).length;
      return [
        project.projectKey,
        {
          ...activity,
          working: activity.working || (botWorkingProjectKeys?.has(project.projectKey) ?? false),
          needsYouCount: activity.needsYouCount + asks,
        },
      ] as const;
    }),
  );
  const lastActivityByProjectKey = resolveProjectLastActivity(
    projectGroups,
    activityThreads ?? threads,
  );
  const settledProjectKeys = resolveSettledProjectKeys({
    groups: projectGroups,
    activityByProjectKey: lastActivityByProjectKey,
    settlements,
    autoSettleAfterDays,
    // oxlint-disable-next-line react/purity -- Day-scale cutoff; any render that moves threads or settings re-reads the clock.
    now: Date.now(),
  });
  // A settled project still shows while it is selected, needs you, or has work running. An
  // unread finish does not hold it, or settling a project that just finished would do nothing.
  const isHidden = (project: SidebarProjectSnapshot) => {
    if (!settledProjectKeys.has(project.projectKey)) return false;
    if (selectedProjectKeys.includes(project.projectKey)) return false;
    const activity = activityByProjectKey.get(project.projectKey);
    return !(activity && (activity.needsYouCount > 0 || activity.working));
  };
  const shownProjects = sortProjectsByLastActivity(
    projectGroups.filter((project) => !isHidden(project)),
    lastActivityByProjectKey,
  );
  const settledProjects = sortProjectsByLastActivity(
    projectGroups.filter(isHidden),
    lastActivityByProjectKey,
  );

  return (
    <nav
      aria-label={gt`Projects`}
      className="relative flex h-full w-14 shrink-0 flex-col items-center border-r border-sidebar-border bg-sidebar/70 py-2 select-none [-webkit-app-region:no-drag]"
    >
      {/* The phone sheet's only close control, where the chat header's toggle sits. */}
      <div className="flex w-full items-center justify-center pb-2 md:hidden">
        <SidebarTrigger aria-label={gt`Close sidebar`} />
      </div>
      {/* Top: All Projects button (Discord Home / DM style) */}
      <div className="group/item relative flex w-full items-center justify-center py-0.5">
        {/* Discord left indicator pill */}
        <span
          aria-hidden="true"
          className={cn(
            "absolute left-0 w-1 rounded-r-full bg-sidebar-foreground transition-[height] duration-200",
            isAllSelected ? "h-10" : "h-0 group-hover/item:h-5",
          )}
        />
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={gt`All projects`}
                aria-pressed={isAllSelected}
                onClick={onSelectAll}
                className={cn(
                  "relative flex size-10 items-center justify-center transition-[border-radius,background-color,color,box-shadow] duration-200 outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  isAllSelected
                    ? "rounded-2xl bg-primary text-primary-foreground"
                    : "rounded-3xl bg-sidebar-control-surface text-sidebar-foreground/80 hover:rounded-2xl hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                )}
              >
                <LayersIcon className="size-5" />
              </button>
            }
          />
          <TooltipPopup side="right" sideOffset={12}>
            <T>All projects</T>
          </TooltipPopup>
        </Tooltip>
      </div>

      <div className="group/item relative flex w-full items-center justify-center py-0.5">
        <span
          aria-hidden="true"
          className={cn(
            "absolute left-0 w-1 rounded-r-full bg-sidebar-foreground transition-[height] duration-200",
            attentionSelected ? "h-10" : "h-0 group-hover/item:h-5",
          )}
        />
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={
                  attentionCount > 0 ? gt`Needs you: ${{ count: attentionCount }}` : gt`Needs you`
                }
                aria-pressed={attentionSelected}
                onClick={onSelectAttention}
                className={cn(
                  "relative flex size-10 items-center justify-center transition-[border-radius,background-color,color,box-shadow] duration-200 outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  attentionSelected
                    ? "rounded-2xl bg-destructive text-white"
                    : cn(
                        "rounded-3xl bg-sidebar-control-surface hover:rounded-2xl hover:bg-sidebar-row-hover",
                        attentionCount > 0
                          ? "text-destructive"
                          : "text-sidebar-foreground/60 hover:text-sidebar-foreground",
                      ),
                )}
              >
                <BellIcon className="size-5" />
                {attentionCount > 0 && !attentionSelected ? (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute -right-1 -bottom-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-3xs leading-none font-semibold text-white tabular-nums ring-2 ring-sidebar"
                  >
                    {attentionCount > 99 ? "99+" : attentionCount}
                  </span>
                ) : null}
              </button>
            }
          />
          <TooltipPopup side="right" sideOffset={12}>
            <div className="flex flex-col gap-0.5">
              <span className="font-medium">
                <T>Needs you</T>
              </span>
              <span className="text-2xs text-muted-foreground">
                <T>Questions, approvals, failures and usage limits across all projects</T>
              </span>
            </div>
          </TooltipPopup>
        </Tooltip>
      </div>

      <div className="group/item relative flex w-full items-center justify-center py-0.5">
        <span
          aria-hidden="true"
          className={cn(
            "absolute left-0 w-1 rounded-r-full bg-sidebar-foreground transition-[height] duration-200",
            botsSelected ? "h-10" : "h-0 group-hover/item:h-5",
          )}
        />
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={botCount === 0 && botsWorking ? gt`Bots, working` : gt`Bots`}
                aria-pressed={botsSelected}
                onClick={onSelectBots}
                className={cn(
                  "relative flex size-10 items-center justify-center transition-[border-radius,background-color,color,box-shadow] duration-200 outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  botsSelected
                    ? "rounded-2xl bg-primary text-primary-foreground"
                    : "rounded-3xl bg-sidebar-control-surface text-sidebar-foreground/60 hover:rounded-2xl hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                )}
              >
                <BotIcon className="size-5" />
                {botCount > 0 ? (
                  <span className="pointer-events-none absolute -right-1 -bottom-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-3xs font-semibold text-white tabular-nums ring-2 ring-sidebar">
                    {botCount}
                  </span>
                ) : botsWorking ? (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full bg-info ring-2 ring-sidebar"
                  />
                ) : null}
              </button>
            }
          />
          <TooltipPopup side="right" sideOffset={12}>
            <div className="flex flex-col gap-0.5">
              <span className="font-medium">
                <T>Bots</T>
              </span>
              <span className="text-2xs text-muted-foreground">
                {botsWorking ? `${gt`Working`} • ` : ""}
                <T>All Bots</T>
              </span>
            </div>
          </TooltipPopup>
        </Tooltip>
      </div>

      {/* Divider */}
      <div className="my-1.5 h-0.5 w-8 shrink-0 rounded-full bg-sidebar-border" />

      {/* Projects list */}
      <div className="flex min-h-0 w-full flex-1 flex-col items-center gap-2 overflow-x-hidden overflow-y-auto py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {shownProjects.map((project) => (
          <SidebarProjectRailItem
            key={project.projectKey}
            project={project}
            isSelected={selectedProjectKeys.includes(project.projectKey)}
            isSettled={settledProjectKeys.has(project.projectKey)}
            activity={activityByProjectKey.get(project.projectKey) ?? NO_ACTIVITY}
            onSelectProject={onSelectProject}
            onToggleProject={onToggleProject}
            onContextMenu={onContextMenu}
          />
        ))}
      </div>

      {settledProjects.length > 0 ? (
        <>
          <div className="my-1.5 h-0.5 w-8 shrink-0 rounded-full bg-sidebar-border" />
          <SettledProjectsButton projects={settledProjects} onSelectProject={onSelectProject} />
        </>
      ) : null}
    </nav>
  );
});

const NO_ACTIVITY: ProjectActivity = { needsYouCount: 0, unread: false, working: false };

function SidebarProjectRailItem({
  project,
  isSelected,
  isSettled,
  activity,
  onSelectProject,
  onToggleProject,
  onContextMenu,
}: {
  readonly project: SidebarProjectSnapshot;
  readonly isSelected: boolean;
  readonly isSettled: boolean;
  readonly activity: ProjectActivity;
  readonly onSelectProject: (projectKey: string) => void;
  readonly onToggleProject: (projectKey: string) => void;
  readonly onContextMenu: SidebarProjectSwitcherProps["onContextMenu"];
}) {
  const gt = useGT();
  const imageTint = useProjectImageTint(project);
  const tint = imageTint === undefined ? projectTintColor(project) : null;
  const tintPercent = isSelected ? 24 : 14;
  const activityStatus =
    activity.needsYouCount > 0
      ? gt`${plural({ count: activity.needsYouCount }, { one: part`${{ count: activity.needsYouCount }} needs you`, other: part`${{ count: activity.needsYouCount }} need you` })}`
      : activity.unread
        ? gt`Done`
        : activity.working
          ? gt`Working`
          : null;
  const activityLabel = activityStatus ? `, ${activityStatus.toLowerCase()}` : "";

  return (
    <div className="group/item relative flex w-full items-center justify-center">
      {/* Discord left indicator pill */}
      <span
        aria-hidden="true"
        className={cn(
          "absolute left-0 w-1 rounded-r-full bg-sidebar-foreground transition-[height] duration-200",
          isSelected
            ? "h-10"
            : activity.unread
              ? "h-2 group-hover/item:h-5"
              : "h-0 group-hover/item:h-5",
        )}
      />
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label={`${project.displayName}${activityLabel}`}
              aria-pressed={isSelected}
              onClick={(event) => {
                if (event.shiftKey) {
                  onToggleProject(project.projectKey);
                } else {
                  onSelectProject(project.projectKey);
                }
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && event.shiftKey) {
                  event.preventDefault();
                  onToggleProject(project.projectKey);
                }
              }}
              onContextMenu={(event) => {
                if (onContextMenu) {
                  event.preventDefault();
                  onContextMenu(
                    project,
                    { x: event.clientX, y: event.clientY },
                    contextMenuSourceOf(event.nativeEvent),
                    isSettled,
                  );
                }
              }}
              className={cn(
                "relative flex size-10 items-center justify-center transition-[border-radius,background-color,color,box-shadow,opacity] duration-200 outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                isSelected ? "rounded-2xl" : "rounded-3xl hover:rounded-2xl",
                isSettled && "opacity-60 hover:opacity-100",
                tint
                  ? // The button carries the monogram's tint, so its own inner tile goes clear.
                    cn(
                      projectIconColorClassName(tint),
                      "[&_[data-slot=project-monogram]_svg]:bg-transparent!",
                    )
                  : imageTint
                    ? null
                    : isSelected
                      ? "bg-sidebar-row-selected text-sidebar-foreground"
                      : "bg-sidebar-control-surface text-sidebar-foreground hover:bg-sidebar-row-hover",
              )}
              style={
                tint || imageTint
                  ? {
                      backgroundColor: `color-mix(in srgb, ${imageTint ?? "currentColor"} ${tintPercent}%, var(--sidebar))`,
                    }
                  : undefined
              }
            >
              <ProjectFavicon
                project={project}
                fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                className="size-5 shrink-0"
              />

              {/* Pin indicator */}
              {project.pinned ? (
                <span className="pointer-events-none absolute -top-1 -right-1 flex size-3.5 items-center justify-center rounded-full bg-sidebar ring-1 ring-sidebar-border">
                  <PinIcon className="size-2 rotate-45 text-muted-foreground" />
                </span>
              ) : null}

              {activity.needsYouCount > 0 ? (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute -right-1 -bottom-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-3xs leading-none font-semibold text-white tabular-nums ring-2 ring-sidebar"
                >
                  {activity.needsYouCount > 9 ? "9+" : activity.needsYouCount}
                </span>
              ) : activity.working ? (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full bg-info ring-2 ring-sidebar"
                />
              ) : null}
            </button>
          }
        />
        <TooltipPopup side="right" sideOffset={12}>
          <div className="flex flex-col gap-0.5">
            <div className="flex items-center gap-1.5">
              <span className="font-medium">{project.displayName}</span>
              {project.remoteEnvironmentLabels.length > 0 ? (
                <span className="rounded-xs bg-muted px-1 text-2xs text-muted-foreground">
                  {project.remoteEnvironmentLabels.join(", ")}
                </span>
              ) : null}
              {project.offline ? <ProjectOfflineLabel /> : null}
            </div>
            <span className="text-2xs text-muted-foreground">
              {project.pinned ? `${gt`Pinned`} • ` : ""}
              {isSettled ? `${gt`Settled`} • ` : ""}
              {activityStatus ? `${activityStatus} • ` : ""}
              <T>Click to switch • Shift+click to toggle</T>
            </span>
          </div>
        </TooltipPopup>
      </Tooltip>
    </div>
  );
}

function SettledProjectsButton({
  projects,
  onSelectProject,
}: {
  readonly projects: ReadonlyArray<SidebarProjectSnapshot>;
  readonly onSelectProject: (projectKey: string) => void;
}) {
  const gt = useGT();
  const label = gt`${plural({ count: projects.length }, { one: part`${{ count: projects.length }} settled project`, other: part`${{ count: projects.length }} settled projects` })}`;
  return (
    <div className="group/item relative flex w-full items-center justify-center">
      <Menu>
        <Tooltip>
          <TooltipTrigger
            render={
              <MenuTrigger
                render={
                  <button
                    type="button"
                    aria-label={label}
                    className="relative flex size-10 items-center justify-center rounded-3xl bg-sidebar-control-surface text-sidebar-foreground/70 transition-[border-radius,background-color,color,box-shadow] duration-200 outline-hidden hover:rounded-2xl hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:rounded-2xl data-popup-open:bg-sidebar-row-hover"
                  >
                    <ArchiveIcon className="size-5" />
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute -right-1 -bottom-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-sidebar-row-selected px-1 text-3xs leading-none font-semibold text-sidebar-foreground tabular-nums ring-2 ring-sidebar"
                    >
                      {projects.length > 99 ? "99+" : projects.length}
                    </span>
                  </button>
                }
              />
            }
          />
          <TooltipPopup side="right" sideOffset={12}>
            {label}
          </TooltipPopup>
        </Tooltip>
        <MenuPopup side="right" align="end">
          <MenuGroup>
            <MenuGroupLabel>
              <T>Settled projects</T>
            </MenuGroupLabel>
            {projects.map((project) => (
              <MenuItem
                key={project.projectKey}
                onClick={() => onSelectProject(project.projectKey)}
              >
                <ProjectFavicon
                  project={project}
                  fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                  className="size-4 shrink-0"
                />
                <span className="min-w-0 truncate">{project.displayName}</span>
                {project.offline ? <ProjectOfflineLabel /> : null}
              </MenuItem>
            ))}
          </MenuGroup>
        </MenuPopup>
      </Menu>
    </div>
  );
}
