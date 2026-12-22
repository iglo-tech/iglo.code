import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { CirclePauseIcon, ListIcon, WorkflowIcon } from "lucide-react";
import { ProjectFavicon } from "../ProjectFavicon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { cn } from "../../lib/utils";
import { workflowReferenceLabel, workflowRunState } from "@t3tools/client-runtime/workflows";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { Link, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import type { KeyboardEvent } from "react";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { WORKFLOW_TONE_TEXT } from "../workflows/WorkflowRunProgress";
import { openedWorkflowRunId } from "../workflows/workflowsSearch";
import { SortableSidebarMarker } from "./SidebarListMarkers";
import type { sidebarWorkflowEntries } from "./sidebarWorkflows";

/** A link opens on Enter alone; the other sidebar rows open on Space too. */
const openOnSpace = (event: KeyboardEvent<HTMLAnchorElement>) => {
  if (event.key !== " ") return;
  event.preventDefault();
  event.currentTarget.click();
};

export function SidebarWorkflowShelf(props: {
  entries: ReturnType<typeof sidebarWorkflowEntries>;
  projectByKey: ReadonlyMap<string, EnvironmentProject>;
  timestampFormat: TimestampFormat;
  expanded: boolean;
  /** Lists its runs even while collapsed, as under Needs you, which holds only what asks. */
  listsAll: boolean;
  onToggle: () => void;
  className: string;
  onOpen: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  // Undefined off the Workflows page, null on the page of all runs.
  const openedKey = useSearch({
    from: "/_chat/workflows",
    shouldThrow: false,
    select: (search) => {
      const runId = openedWorkflowRunId(search);
      return runId === null ? null : JSON.stringify([search.env, runId]);
    },
  });
  const rowClassName = (active: boolean) =>
    cn(
      "flex h-9 items-center gap-2.5 rounded-md px-2.5 text-sm text-sidebar-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      active
        ? "bg-sidebar-row-active light:ring-1 light:ring-inset light:ring-sidebar-border/70 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
        : "hover:bg-sidebar-row-hover",
    );
  // Collapsed, the shelf still shows the run that is open, as the thread shelves do.
  const entries =
    props.expanded || props.listsAll
      ? props.entries
      : props.entries.filter((entry) => entry.key === openedKey);
  const format = (at: string) => formatDateTimeTimestamp(at, props.timestampFormat);
  return (
    <SortableSidebarMarker
      marker="workflows-header"
      data-testid="sidebar-workflows-header"
      className={props.className}
    >
      <div className="relative mx-0.5 h-8">
        <CollapsibleSectionHeader
          data-sidebar-row="shelf:workflows"
          expanded={props.expanded}
          onClick={props.onToggle}
          tone="muted"
          accessory={<span className="font-normal tabular-nums">{props.entries.length}</span>}
        >
          <T>Workflows</T>
        </CollapsibleSectionHeader>
      </div>
      {(props.expanded || entries.length > 0) && (
        <ul>
          {entries.map(({ key, environmentId, node, run, agentWakes, projectKey }) => {
            const { word, tone } = workflowRunState(node, m);
            const project = projectKey ? props.projectByKey.get(projectKey) : undefined;
            const subject = run.subject;
            const number = subject?.url?.match(
              /\/(?:issues|pull|merge_requests)\/(\d+)(?:[/?#]|$)/,
            )?.[1];
            const label = number
              ? `#${number}`
              : subject && (subject.kind === "issue" || subject.kind === "pullRequest")
                ? workflowReferenceLabel(subject)
                : null;
            const title = subject?.title || run.title || run.workflow;
            const topic =
              label && !title.startsWith(label)
                ? `${label} ${title.endsWith(label) ? run.workflow : title}`
                : title;
            const reason = run.status === "paused" || run.status === "stopped" ? run.detail : null;
            const wake = run.resumesAt ?? run.wakesAt;
            return (
              <li key={key}>
                <SharedTooltipTrigger
                  side="right"
                  label={
                    <span className="block max-w-xs wrap-anywhere">
                      <span className="block font-medium">{run.title || topic}</span>
                      <span className="block">
                        {run.workflow} · {word}
                      </span>
                      {reason && <span className="block">{reason}</span>}
                      {wake && (
                        <span className="block">{gt`Workflow resumes ${{ time: format(wake) }}`}</span>
                      )}
                      {agentWakes.map((at) => (
                        <span
                          className="block"
                          key={at}
                        >{gt`Agent resumes ${{ time: format(at) }}`}</span>
                      ))}
                    </span>
                  }
                  render={
                    <Link
                      to="/workflows"
                      search={{ env: environmentId, run: run.runId }}
                      // The row says itself whether it is open: a partial match would also mark
                      // the run picked on the page of all runs.
                      activeOptions={{ exact: true }}
                      aria-current={key === openedKey ? "page" : undefined}
                      onClick={props.onOpen}
                      onKeyDown={openOnSpace}
                      data-sidebar-row={`workflow:${environmentId}:${run.runId}`}
                      data-sidebar-parent="shelf:workflows"
                      className={rowClassName(key === openedKey)}
                    />
                  }
                >
                  {project ? (
                    <ProjectFavicon project={project} className="size-4 shrink-0" />
                  ) : (
                    <WorkflowIcon
                      aria-hidden
                      className="size-4 shrink-0 text-sidebar-muted-foreground"
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate font-medium">{topic}</span>
                  {run.status === "paused" && tone !== "input" ? (
                    <>
                      <CirclePauseIcon
                        aria-hidden
                        className="size-3.5 shrink-0 text-sidebar-muted-foreground"
                      />
                      <span className="sr-only">{word}</span>
                    </>
                  ) : (
                    <span className={cn("shrink-0 text-xs", WORKFLOW_TONE_TEXT[tone])}>{word}</span>
                  )}
                </SharedTooltipTrigger>
              </li>
            );
          })}
          {props.expanded && (
            <li>
              <Link
                to="/workflows"
                activeOptions={{ exact: true }}
                aria-current={openedKey === null ? "page" : undefined}
                onClick={props.onOpen}
                onKeyDown={openOnSpace}
                data-sidebar-row="workflows:all"
                data-sidebar-parent="shelf:workflows"
                className={cn(
                  rowClassName(openedKey === null),
                  openedKey !== null && "text-sidebar-muted-foreground",
                )}
              >
                <ListIcon aria-hidden className="size-4 shrink-0 text-sidebar-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">
                  <T>All workflow runs</T>
                </span>
              </Link>
            </li>
          )}
        </ul>
      )}
    </SortableSidebarMarker>
  );
}
