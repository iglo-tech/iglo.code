import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { CirclePauseIcon, WorkflowIcon } from "lucide-react";
import { ProjectFavicon } from "../ProjectFavicon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { cn } from "../../lib/utils";
import { workflowReferenceLabel, workflowRunState } from "@t3tools/client-runtime/workflows";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { WORKFLOW_TONE_TEXT } from "../workflows/WorkflowRunProgress";
import { SortableSidebarMarker } from "./SidebarListMarkers";
import type { sidebarWorkflowEntries } from "./sidebarWorkflows";

export function SidebarWorkflowShelf(props: {
  entries: ReturnType<typeof sidebarWorkflowEntries>;
  projectByKey: ReadonlyMap<string, EnvironmentProject>;
  timestampFormat: TimestampFormat;
  className: string;
  onOpen: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const gt = useGT();
  const m = useMessages();
  const format = (at: string) => formatDateTimeTimestamp(at, props.timestampFormat);
  return (
    <SortableSidebarMarker marker="workflows-header" className={props.className}>
      <div className="relative mx-0.5 h-8">
        <CollapsibleSectionHeader
          data-sidebar-row="shelf:workflows"
          expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          tone="muted"
          accessory={<span className="font-normal tabular-nums">{props.entries.length}</span>}
        >
          <T>Workflows</T>
        </CollapsibleSectionHeader>
      </div>
      {expanded && (
        <ul>
          {props.entries.map(({ key, environmentId, run, agentWakes, projectKey }) => {
            const { word, tone } = workflowRunState({ run, questions: [], children: [] }, m);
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
                      search={{ env: environmentId, run: run.runId, detail: "run" }}
                      onClick={props.onOpen}
                      data-sidebar-row={`workflow:${environmentId}:${run.runId}`}
                      data-sidebar-parent="shelf:workflows"
                      className="flex h-9 items-center gap-2.5 rounded-md px-2.5 text-sm text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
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
                  {run.status === "paused" ? (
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
        </ul>
      )}
    </SortableSidebarMarker>
  );
}
