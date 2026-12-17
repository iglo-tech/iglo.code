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
          {props.entries.map(({ key, environmentId, run, agentWakes }) => {
            const { word, tone } = workflowRunState({ run, questions: [], children: [] }, m);
            const label = run.subject && workflowReferenceLabel(run.subject);
            const title = run.subject?.title || run.title || run.workflow;
            const topic = label && !title.includes(label) ? `${label} ${title}` : title;
            const reason = run.status === "paused" || run.status === "stopped" ? run.detail : null;
            const wake = run.resumesAt ?? run.wakesAt;
            return (
              <li key={key}>
                <Link
                  to="/workflows"
                  search={{ env: environmentId, run: run.runId, detail: "run" }}
                  onClick={props.onOpen}
                  className="block rounded-md px-2 py-1.5 text-xs text-sidebar-muted-foreground hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 focus-visible:outline-none"
                  title={[topic, reason].filter(Boolean).join("\n")}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="truncate">{run.workflow}</span>
                    <span className={WORKFLOW_TONE_TEXT[tone]}>{word}</span>
                  </span>
                  <span className="block truncate text-sm font-medium text-sidebar-foreground">
                    {topic}
                  </span>
                  {reason && <span className="line-clamp-2 wrap-anywhere">{reason}</span>}
                  {wake && (
                    <span className="block">{gt`Workflow resumes ${{ time: format(wake) }}`}</span>
                  )}
                  {agentWakes.map((at) => (
                    <span
                      className="block"
                      key={at}
                    >{gt`Agent resumes ${{ time: format(at) }}`}</span>
                  ))}
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </SortableSidebarMarker>
  );
}
