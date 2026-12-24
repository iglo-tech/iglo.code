import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { ArrowRightIcon, BotIcon, ChevronDownIcon } from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import {
  useProjects,
  useQuietThreadProjection,
  useQuietThreadShell,
  useQuietThreadShells,
} from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { selectBotThreadRows } from "./botThreads";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";

const INITIAL_COUNT = 6;
const PAGE_COUNT = 12;

/**
 * iglo.code fork: in a bot thread, the threads the bot launched or delegated to, each a plain
 * link to that thread. Styled like the lineage panel's agent lists.
 */
export function BotThreadsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const ref = scopeThreadRef(props.environmentId, props.threadId);
  const bot = useQuietThreadShell(ref);
  const projection = useQuietThreadProjection(bot?.isBot === true ? ref : null)?.projection ?? null;
  const shells = useQuietThreadShells();
  const projects = useProjects();
  const [expanded, setExpanded] = useState(true);
  const [visibleCount, setVisibleCount] = useState(INITIAL_COUNT);
  if (bot?.isBot !== true) return null;
  const rows = selectBotThreadRows({
    environmentId: props.environmentId,
    botThreadId: props.threadId,
    botProjectId: bot.projectId,
    shells,
    subagents: projection?.subagents ?? [],
  });
  const visibleRows = rows.slice(0, visibleCount);
  const hiddenCount = rows.length - visibleRows.length;
  return (
    <ThreadDetailsSection
      headingId="thread-details-bot-threads-heading"
      title={gt`Bot's threads`}
      showHeading={false}
      data-bot-threads-panel
    >
      <div>
        <ThreadDetailsControl aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <BotIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
          <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 flex-1 truncate")}>
            <T>Bot's threads</T>
          </span>
          {expanded ? null : (
            <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">
              {rows.length}
            </span>
          )}
          <ChevronDownIcon
            aria-hidden
            className={cn(
              THREAD_DETAILS_PANEL_CHEVRON_CLASS,
              "transition-transform",
              !expanded && "-rotate-90",
            )}
          />
        </ThreadDetailsControl>
        {expanded ? (
          rows.length === 0 ? (
            <p className="px-2.5 py-1.5 text-xs text-muted-foreground">
              <T>Threads this bot launches or delegates to show here.</T>
            </p>
          ) : (
            <>
              <ul
                aria-label={gt`Bot's threads`}
                className="m-0 max-h-[13.5rem] list-none overflow-y-auto p-0"
              >
                {visibleRows.map((row) => {
                  const project = projects.find(
                    (candidate) =>
                      candidate.environmentId === row.environmentId &&
                      candidate.id === row.projectId,
                  );
                  return (
                    <li
                      key={`${row.environmentId}:${row.threadId}`}
                      data-bot-thread-row={row.threadId}
                      className="group relative flex h-8 items-center rounded-lg"
                    >
                      <ThreadDetailsControl
                        size="sm"
                        variant="ghost"
                        part="row"
                        title={row.title}
                        onClick={() =>
                          void navigate({
                            to: "/$environmentId/$threadId",
                            params: buildThreadRouteParams(
                              scopeThreadRef(row.environmentId, row.threadId),
                            ),
                          })
                        }
                      >
                        <ThreadRelationshipIcon status={row.status} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-left text-sm font-medium leading-4 text-foreground/85">
                            {row.title}
                          </span>
                        </span>
                        <span className="flex max-w-1/2 shrink-0 gap-1 text-2xs text-muted-foreground">
                          {project ? <span className="truncate">{project.title}</span> : null}
                          {row.status ? (
                            <span className="shrink-0">
                              {project ? "· " : null}
                              {threadRelationshipStatusLabel(row.status, m)}
                            </span>
                          ) : null}
                        </span>
                        <ArrowRightIcon className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
                      </ThreadDetailsControl>
                    </li>
                  );
                })}
              </ul>
              {hiddenCount > 0 ? (
                <ThreadDetailsControl
                  size="sm"
                  variant="ghost"
                  part="row"
                  onClick={() => setVisibleCount((count) => count + PAGE_COUNT)}
                >
                  <span className="text-sm font-medium text-muted-foreground/70">
                    <T>
                      Show <Var>{Math.min(hiddenCount, PAGE_COUNT)}</Var> more
                    </T>
                  </span>
                </ThreadDetailsControl>
              ) : null}
            </>
          )
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
