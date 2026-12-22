import { workflowReferenceThreadId } from "@t3tools/client-runtime/workflows";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  type WorkflowRunNode,
  withWorkflowRun,
} from "@t3tools/client-runtime/workflows";
import {
  type EnvironmentId,
  WorkflowRequestError,
  type WorkflowRunsSnapshot,
} from "@t3tools/contracts";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ListIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import { type KeyboardEvent, useEffect, useRef } from "react";

import { isElectron } from "~/env";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { textDirection } from "../../textDirection";
import { Button } from "../ui/button";
import { MiddleTruncate } from "../ui/middle-truncate";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { useWorkflowsEnvironment } from "./useWorkflowEnvironmentIds";
import { activeWorkflowPaneTab, type WorkflowPaneTab } from "./workflowPane.logic";
import { useWorkflowRunProjects, WorkflowRunProjectIcon } from "./WorkflowRunProject";
import { WorkflowRunFeed, WorkflowStateWord, WorkflowStopButton } from "./WorkflowRunFeed";
import {
  isEditable,
  LETTER_WIDGETS,
  LinkedViewer,
  RunLayer,
  showsReference,
} from "./WorkflowRunLayers";
import { WorkflowsEmpty, WorkflowsUnavailable } from "./WorkflowsEmpty";
import type { WorkflowsSearch } from "./workflowsSearch";

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** A linked item opened over its run, which is the entry before; kept through a reload. */
    readonly overWorkflowRun?: boolean;
  }
}

const isWorkflowRequestError = Schema.is(WorkflowRequestError);
const NO_RUNS: WorkflowRunsSnapshot = { workflows: [], runs: [], questions: [] };

/** One run, opened as a thread is: the whole content area, with the app sidebar left as it was. */
export function WorkflowRunPage({
  search,
  runId,
}: {
  readonly search: WorkflowsSearch;
  readonly runId: string;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const router = useRouter();
  const { asked, away, label, severalServers, starting, turnedOff, unknown, ...environment } =
    useWorkflowsEnvironment(search.env);
  // A run already read stays on screen while its server is away.
  const environmentId = environment.environmentId ?? (turnedOff ? null : asked);
  const live = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.workflowsLive({ environmentId, input: {} }),
  );
  // Read on its own too: the list holds only the newest runs, and drops this one some time after
  // it ends.
  const detail = useEnvironmentQuery(
    environmentId === null
      ? null
      : serverEnvironment.workflowRun({ environmentId, input: { runId } }),
  );
  const snapshot = withWorkflowRun(live.data ?? NO_RUNS, detail.data);
  const nodes = allWorkflowRunNodes(
    groupWorkflowRuns(snapshot.workflows, snapshot.runs, snapshot.questions),
  );
  const node = nodes.find((candidate) => candidate.run.runId === runId) ?? null;
  const env = environmentId === null ? {} : { env: environmentId };

  const shownTab = activeWorkflowPaneTab(search);
  const viewerBox = useRef<HTMLDivElement | null>(null);
  const viewerScroll = useRef<HTMLDivElement | null>(null);
  const runBox = useRef<HTMLDivElement | null>(null);
  const runScroll = useRef<HTMLDivElement | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const openTab = (tab: WorkflowPaneTab) => {
    const active = document.activeElement;
    opener.current = active instanceof HTMLElement ? active : null;
    void navigate({
      to: "/workflows",
      search: { ...env, run: runId, pane: [tab] },
      state: { overWorkflowRun: true },
    });
  };
  const closeTab = () => {
    // An item opened from its address has no run under it in the history to go back to.
    if (router.state.location.state.overWorkflowRun === true) router.history.back();
    else void navigate({ to: "/workflows", search: { ...env, run: runId }, replace: true });
  };
  const covered = shownTab !== null;
  const wasCovered = useRef(covered);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus into a linked item as it opens and back to what opened it, which is inert until the item closes
  useEffect(() => {
    if (wasCovered.current === covered) return;
    wasCovered.current = covered;
    if (covered) return;
    const target = opener.current;
    opener.current = null;
    if (target?.isConnected) target.focus({ preventScroll: true });
    else runScroll.current?.focus({ preventScroll: true, focusVisible: false });
  }, [covered]);
  const attachViewer = (element: HTMLDivElement | null) => {
    if (element === null || viewerScroll.current === element) return;
    viewerScroll.current = element;
    element.focus({ preventScroll: true });
  };
  // As opening a thread moves focus to it, so the run scrolls by the keyboard at once.
  const attachRun = (element: HTMLDivElement | null) => {
    if (element === null || runScroll.current === element) return;
    runScroll.current = element;
    const active = document.activeElement;
    // Someone moving through the sidebar by keyboard, or typing, keeps their place.
    if (covered || isEditable(active) || active?.matches("[data-sidebar-row]:focus-visible"))
      return;
    // Nobody moved here by keyboard, so a reload draws no focus ring around the page.
    element.focus({ preventScroll: true, focusVisible: false });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented || !covered) return;
    const target = event.target;
    // A field, a picker or a dialog in the item has its own use for Esc.
    if (
      !(target instanceof Element) ||
      !viewerBox.current?.contains(target) ||
      isEditable(target) ||
      target.closest(`${LETTER_WIDGETS},[role=dialog],[role=alertdialog]`) !== null
    ) {
      return;
    }
    event.preventDefault();
    closeTab();
  };

  const notFound = detail.error !== null && isWorkflowRequestError(detail.failure);
  const references = [
    ...(node?.run.subject === undefined ? [] : [node.run.subject]),
    ...(detail.data?.references ?? []),
  ];
  const allRuns = <Link to="/workflows" search={{ view: "all" }} />;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background" onKeyDown={onKeyDown}>
      <WorkspacePageHeader electron={isElectron}>
        <WorkspaceBreadcrumb ariaLabel={gt`Workflow run breadcrumb`} className="flex-1">
          {node === null || environmentId === null ? null : (
            <RunProject environmentId={environmentId} node={node} />
          )}
          <WorkspaceBreadcrumbItem current className="min-w-10 flex-1">
            <h1 className="min-w-0">
              <WorkspaceBreadcrumbText title={node?.run.title}>
                {node === null ? (
                  <T>Workflow run</T>
                ) : (
                  <bdi dir={textDirection(node.run.title)}>{node.run.title}</bdi>
                )}
              </WorkspaceBreadcrumbText>
            </h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        {node === null || environmentId === null ? null : (
          <>
            <WorkflowStateWord node={node} />
            {away === null ? (
              <WorkflowStopButton environmentId={environmentId} run={node.run} />
            ) : null}
          </>
        )}
        <Button size="sm" variant="outline" aria-label={gt`All workflow runs`} render={allRuns}>
          <ListIcon />
          <span className="hidden sm:inline">
            <T context="every workflow run">All runs</T>
          </span>
        </Button>
      </WorkspacePageHeader>
      {node !== null && environmentId !== null ? (
        <>
          <div className="relative flex min-h-0 flex-1 flex-col">
            <RunLayer boxRef={runBox} scrollRef={attachRun} covered={covered} focusDefault>
              <div className="mx-auto w-full max-w-6xl">
                <WorkflowRunFeed
                  environmentId={environmentId}
                  node={node}
                  parent={nodes.find(({ run }) => run.runId === node.run.parentRunId)?.run ?? null}
                  shownTab={shownTab}
                  titled={false}
                  server={severalServers && label !== null ? { environmentId, label } : null}
                  away={away}
                  onSelect={(next) =>
                    void navigate({ to: "/workflows", search: { ...env, run: next } })
                  }
                  onOpenThread={(thread) =>
                    openTab({
                      thread: thread.threadId,
                      ...(thread.environmentId === null ? {} : { env: thread.environmentId }),
                    })
                  }
                  onOpenReference={(reference) => {
                    // A thread opens as an agent's does, as its transcript.
                    const threadId = workflowReferenceThreadId(reference);
                    openTab(
                      threadId === null
                        ? { kind: reference.kind, key: reference.key }
                        : { thread: threadId },
                    );
                  }}
                />
              </div>
            </RunLayer>
            {shownTab === null ? null : (
              <LinkedViewer
                environmentId={environmentId}
                tab={shownTab}
                reference={
                  references.find((reference) => showsReference(shownTab, reference)) ?? null
                }
                problem={
                  detail.error !== null
                    ? detail.error
                    : detail.data !== null
                      ? gt`This run no longer lists it.`
                      : null
                }
                runProblem={null}
                boxRef={viewerBox}
                scrollRef={attachViewer}
                backTo="run"
                onBack={closeTab}
              />
            )}
          </div>
        </>
      ) : unknown ? (
        <WorkflowsEmpty
          title={gt`This run is not here`}
          description={gt`This app is not connected to the server in this link.`}
        />
      ) : away !== null ? (
        <WorkflowsEmpty
          title={gt`${{ name: away }} is not connected`}
          description={gt`The run shows again when it reconnects.`}
        />
      ) : !starting && environmentId === null ? (
        <WorkflowsUnavailable turnedOff={turnedOff} />
      ) : detail.error !== null ? (
        <WorkflowsEmpty
          title={notFound ? gt`This run is not here` : gt`Could not load the run`}
          description={notFound ? gt`This server has no run with that link.` : detail.error}
        />
      ) : (
        <p className="p-5 text-xs text-muted-foreground" role="status">
          <T>Loading the run…</T>
        </p>
      )}
    </div>
  );
}

/** The project the run is for, named as a thread's header names its own. */
function RunProject({
  environmentId,
  node,
}: {
  readonly environmentId: EnvironmentId;
  readonly node: WorkflowRunNode;
}) {
  const [found] = useWorkflowRunProjects([{ environmentId, run: node.run }]).values();
  if (found === undefined) return null;
  return (
    <>
      <WorkspaceBreadcrumbItem className="shrink max-sm:hidden">
        <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
          <WorkflowRunProjectIcon project={found.project} className="size-3.5" />
          <MiddleTruncate
            data-slot="workspace-breadcrumb-text"
            value={found.name}
            variant="cap-aligned"
          />
        </span>
      </WorkspaceBreadcrumbItem>
      <WorkspaceBreadcrumbSeparator className="max-sm:hidden">
        <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
      </WorkspaceBreadcrumbSeparator>
    </>
  );
}
