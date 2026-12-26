import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { workflowReferenceThreadId } from "@t3tools/client-runtime/workflows";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowRunSubject } from "@t3tools/contracts/workflow";
import { useNavigate, useRouter, useSearch, Navigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { FileCode2Icon } from "lucide-react";
import { lazy, Suspense, useRef, useState, type MouseEvent } from "react";

import { isElectron } from "~/env";
import { type FileContextMenuAction, useFileContextMenu } from "../../fileContextMenu";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { readLocalApi } from "../../localApi";
import { useFileCopy } from "../files/useFileCopy";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useWorkflowServers, useWorkflowsEnvironment } from "./useWorkflowEnvironmentIds";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { WorkflowsEmpty, WorkflowsUnavailable } from "./WorkflowsEmpty";
import { WorkflowInbox } from "./WorkflowInbox";
import {
  activeWorkflowPaneTab,
  toggleWorkflowPaneTab,
  type WorkflowPaneState,
} from "./workflowPane.logic";
import { WorkflowRunPage } from "./WorkflowRunPage";
import type { WorkflowRunRef } from "./workflowInbox.logic";
import { openedWorkflowRunId, type WorkflowsSearch } from "./workflowsSearch";

const COPY_PATH = "copy-path";
const COPY_FILE = "copy-file";

// The editor brings the code view's highlighter with it, which the run list has no use for.
const WorkflowDefinitionEditor = lazy(() => import("./WorkflowDefinitionEditor"));

export function WorkflowsPage() {
  const search = useSearch({ from: "/_chat/workflows" });
  const runId = openedWorkflowRunId(search);
  const { environmentId } = useWorkflowsEnvironment(search.env);
  if (runId !== null && search.env === undefined && environmentId !== null) {
    // A link without a server means the default one; named, it is the run its sidebar row opens.
    return <Navigate to="/workflows" search={{ ...search, env: environmentId }} replace />;
  }
  return (
    <SidebarInset
      {...workspaceAreaProps("workflows", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      {runId === null ? (
        <WorkflowsOverview search={search} />
      ) : (
        <WorkflowRunPage key={`${search.env}:${runId}`} search={search} runId={runId} />
      )}
    </SidebarInset>
  );
}

function WorkflowsOverview({ search }: { readonly search: WorkflowsSearch }) {
  const navigate = useNavigate();
  const gt = useGT();
  const m = useMessages();
  const editing = Boolean(search.definitions) || search.file !== undefined;
  const servers = useWorkflowServers(!editing);
  const allServers = search.definitions === "all" && search.file === undefined;
  const { connected, asked, environmentId, starting, turnedOff, away, label } =
    useWorkflowsEnvironment(allServers ? undefined : search.env);
  const several = connected.length > 1;
  const select = (next: WorkflowsSearch) =>
    void navigate({ to: "/workflows", search: next, replace: true });
  // A level of the page, which the browser's Back should step out of again.
  const go = (next: WorkflowsSearch) => void navigate({ to: "/workflows", search: next });
  // A run or file is named with the server it is on, so the same address never means another.
  const pinned = search.env ?? environmentId ?? undefined;
  /** The run the address names: picked in the list, and still so on the way back from a file. */
  const run =
    search.run === undefined || pinned === undefined ? {} : { env: pinned, run: search.run };
  const selectedRun: WorkflowRunRef | null =
    search.run === undefined || pinned === undefined
      ? null
      : { environmentId: EnvironmentId.make(pinned), runId: search.run };
  const runAddress = (ref: WorkflowRunRef) => ({ env: ref.environmentId, run: ref.runId });
  // Every step within these pages names its view: a run without one opens on its own.
  const view = search.view ?? "all";
  const scopeView = { view };
  const queue = view === "queue" && !editing;
  const runOpen = search.detail === "run";
  // Opening or closing what is in place of a question keeps the list, with its place, under it.
  const stay = { ...scopeView, ...(runOpen ? { detail: "run" as const } : {}) };
  // The two views are one list in two scopes; the list keeps its own pick across the switch.
  const switchView = (next: "all" | "queue") => {
    if ((next === "queue") === queue) return;
    go({ view: next });
  };
  // A run opened in place of its question is a step Browser Back undoes; closing it does the same.
  const router = useRouter();
  // The history entry the run was opened from: Back returns there only from the entry it pushed,
  // not from an older one reached by Back or a saved link.
  const runDetailFrom = useRef<number | null>(null);
  const openRunDetail = (ref: WorkflowRunRef) => {
    runDetailFrom.current = router.state.location.state.__TSR_index;
    // The entry under it names this run first: a pick in the list does not reach the address,
    // and Back would otherwise land on whatever run the address named before.
    void navigate({
      to: "/workflows",
      search: { ...scopeView, ...runAddress(ref) },
      replace: true,
    }).then(() => go({ ...scopeView, ...runAddress(ref), detail: "run" }));
  };
  const closeRunDetail = () => {
    const from = runDetailFrom.current;
    runDetailFrom.current = null;
    if (from !== null && router.state.location.state.__TSR_index === from + 1) {
      router.history.back();
    } else select({ ...scopeView, ...run });
  };
  // An open file stays open while its environment is away, so a draft in it is not lost.
  const fileEnvironmentId =
    environmentId ?? (search.file === undefined || turnedOff ? null : asked);
  const [fileActions, setFileActions] = useState<HTMLElement | null>(null);
  const definitions = useEnvironmentQuery(
    fileEnvironmentId === null || search.file === undefined
      ? null
      : serverEnvironment.workflowDefinition({ environmentId: fileEnvironmentId, input: {} }),
  );
  const fileMenu = useFileContextMenu(fileEnvironmentId);
  const copyFile = useFileCopy(fileEnvironmentId);
  /** What a right click on the open file's name offers: its path, and the editors on that machine. */
  const showFileMenu = (event: MouseEvent) => {
    const api = readLocalApi();
    const directory = definitions.data?.directory;
    if (api === undefined || directory === undefined || search.file === undefined) return;
    event.preventDefault();
    const path = `${directory}/${search.file}`;
    const target = {
      environmentId: fileEnvironmentId,
      filePath: search.file,
      workspaceRoot: directory,
    };
    void api.contextMenu
      .show(
        [
          { id: COPY_PATH, label: gt`Copy path` },
          ...(copyFile ? [{ id: COPY_FILE, label: gt`Copy file` }] : []),
          ...fileMenu.buildItems(target),
        ],
        { x: event.clientX, y: event.clientY },
      )
      .then((picked) => {
        if (picked === null) return;
        if (picked === COPY_FILE) return copyFile?.(directory, path);
        if (picked === COPY_PATH) {
          return void writeTextToClipboard(path).catch((error: unknown) => {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: gt`Failed to copy path`,
                description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
              }),
            );
          });
        }
        return fileMenu.activate(picked as FileContextMenuAction, target);
      });
  };
  // The run stays in the address, so the breadcrumb back to the runs reopens it.
  const openDefinitions = (owner = pinned) =>
    go({
      ...scopeView,
      ...(owner === undefined ? {} : { env: owner }),
      ...(owner === pinned ? run : {}),
      definitions: true,
    });
  /** The definitions of every server, where there are several. */
  const openAllDefinitions = () =>
    several
      ? go({ ...scopeView, ...run, definitions: "all" })
      : openDefinitions(connected[0]?.environmentId);
  const openFile = (file: string | null, owner: string | undefined) => {
    if (file === null) {
      return search.definitions === "all"
        ? go({ ...scopeView, ...run, definitions: "all" })
        : openDefinitions(owner);
    }
    const definitions = search.definitions === "all" ? ("all" as const) : true;
    go({
      ...scopeView,
      ...(owner === pinned ? run : {}),
      ...(owner === undefined ? {} : { env: owner }),
      definitions,
      file,
    });
  };
  const serverLabel = allServers ? gt`All servers` : label;
  // The linked item open in place of the detail, which belongs to the run: picking another closes it.
  const pane: WorkflowPaneState =
    editing || search.pane === undefined
      ? {}
      : search.tab === undefined
        ? { pane: search.pane }
        : { pane: search.pane, tab: search.tab };
  const shownTab = activeWorkflowPaneTab(pane);
  const togglePane = (ref: WorkflowRunRef, tab: Parameters<typeof toggleWorkflowPaneTab>[1]) =>
    select({
      ...stay,
      ...runAddress(ref),
      ...toggleWorkflowPaneTab(
        ref.runId === selectedRun?.runId && ref.environmentId === selectedRun.environmentId
          ? pane
          : {},
        tab,
      ),
    });
  const openReference = (ref: WorkflowRunRef, reference: WorkflowRunSubject) => {
    // A thread opens as an agent's does, as its transcript.
    const threadId = workflowReferenceThreadId(reference);
    togglePane(
      ref,
      threadId === null ? { kind: reference.kind, key: reference.key } : { thread: threadId },
    );
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel={gt`Workflows breadcrumb`} className="flex-1">
            <WorkspaceBreadcrumbItem current={!editing}>
              {editing ? (
                <button
                  type="button"
                  onClick={() => go({ ...scopeView, ...run })}
                  className="inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <WorkspaceBreadcrumbText>
                    <T>Workflows</T>
                  </WorkspaceBreadcrumbText>
                </button>
              ) : (
                <h1 className="truncate">
                  {queue ? <T>Runs that need you</T> : <T>All workflow runs</T>}
                </h1>
              )}
            </WorkspaceBreadcrumbItem>
            {editing ? (
              <>
                <WorkspaceBreadcrumbSeparator>
                  <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                </WorkspaceBreadcrumbSeparator>
                <WorkspaceBreadcrumbItem current={search.file === undefined}>
                  {search.file === undefined ? (
                    <h1 className="truncate">
                      <T context="workflow definition files">Definitions</T>
                    </h1>
                  ) : (
                    <button
                      type="button"
                      onClick={() => openFile(null, pinned)}
                      className="inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <WorkspaceBreadcrumbText>
                        <T context="workflow definition files">Definitions</T>
                      </WorkspaceBreadcrumbText>
                    </button>
                  )}
                </WorkspaceBreadcrumbItem>
              </>
            ) : null}
            {search.file === undefined ? null : (
              <>
                <WorkspaceBreadcrumbSeparator>
                  <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                </WorkspaceBreadcrumbSeparator>
                <WorkspaceBreadcrumbItem current className="min-w-10 flex-1">
                  <h1 className="min-w-0" onContextMenu={showFileMenu}>
                    <WorkspaceBreadcrumbText className="font-mono">
                      {search.file}
                    </WorkspaceBreadcrumbText>
                  </h1>
                </WorkspaceBreadcrumbItem>
              </>
            )}
          </WorkspaceBreadcrumb>
          {editing &&
          connected.length > 0 &&
          (allServers || several || away !== null || turnedOff) ? (
            <Select
              value={allServers ? "" : (environmentId ?? asked)}
              itemToStringValue={(value) => value || "all"}
              onValueChange={(value) => {
                if (value === null) return;
                if (value === "") select({ ...scopeView, definitions: "all" });
                else select({ env: value, ...scopeView, definitions: true });
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-auto max-w-72"
                aria-label={gt({ context: "an iglo.code server to pick" })`Environment`}
              >
                <SelectValue>{serverLabel}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {allServers || several ? <SelectItem value="">{gt`All servers`}</SelectItem> : null}
                {connected.map((environment) => (
                  <SelectItem key={environment.environmentId} value={environment.environmentId}>
                    {environment.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          {search.file === undefined ? null : (
            <div ref={setFileActions} className="flex shrink-0 items-center gap-2" />
          )}
          {servers.length === 0 ? null : (
            <ToggleGroup
              aria-label={gt`How to show workflows`}
              size="sm"
              value={[queue ? "queue" : "all"]}
              onValueChange={(next) => {
                if (next[0] === "queue" || next[0] === "all") switchView(next[0]);
              }}
            >
              <Toggle value="queue">
                <T context="workflow runs that wait on the user, worked through one by one">
                  Needs you
                </T>
              </Toggle>
              <Toggle value="all">
                <T context="every workflow run">All runs</T>
              </Toggle>
            </ToggleGroup>
          )}
          {connected.length === 0 || editing ? null : (
            <Button
              size="sm"
              variant="outline"
              aria-label={gt({ context: "workflow definition files" })`Definitions`}
              onClick={openAllDefinitions}
            >
              <FileCode2Icon />
              <span className="hidden sm:inline">
                <T context="workflow definition files">Definitions</T>
              </span>
            </Button>
          )}
        </WorkspacePageHeader>
        {editing && fileEnvironmentId !== null ? (
          <Suspense
            fallback={
              <p className="p-6 text-sm text-muted-foreground" role="status">
                <T>Loading the editor…</T>
              </p>
            }
          >
            <div
              className={cn(
                "scrollbar-gutter-both",
                allServers ? "min-h-0 flex-1 overflow-auto" : "contents",
              )}
            >
              {(allServers ? connected : [{ environmentId: fileEnvironmentId, label: null }]).map(
                ({ environmentId: owner, label }) => (
                  <section
                    key={owner}
                    className={
                      allServers ? "mx-auto w-full max-w-3xl space-y-1 p-4 sm:p-6" : "contents"
                    }
                  >
                    {label === null ? null : (
                      <h2 dir="auto" className="truncate text-sm font-medium">
                        {label}
                      </h2>
                    )}
                    <WorkflowDefinitionEditor
                      environmentId={owner}
                      file={search.file ?? null}
                      away={away}
                      onOpen={(file) => openFile(file, owner)}
                      actions={fileActions}
                      grouped={allServers}
                    />
                  </section>
                ),
              )}
            </div>
          </Suspense>
        ) : starting && (editing || servers.length === 0) ? (
          <p className="p-6 text-sm text-muted-foreground" role="status">
            {editing ? <T>Loading the workflow files…</T> : <T>Loading workflow runs…</T>}
          </p>
        ) : editing && away !== null ? (
          <WorkflowsEmpty
            title={gt`${{ name: away }} is not connected`}
            description={gt`Its workflows show again when it reconnects. Pick another environment to see its runs.`}
          />
        ) : editing || servers.length === 0 ? (
          <WorkflowsUnavailable turnedOff={turnedOff} />
        ) : (
          <WorkflowInbox
            servers={servers}
            scope={queue ? "needs-you" : "all"}
            selectedRun={selectedRun}
            runOpen={runOpen}
            onOpenRunDetail={openRunDetail}
            onCloseRunDetail={closeRunDetail}
            onOpenRun={(ref) => go({ view: "all", ...runAddress(ref) })}
            onLeaveRun={() => select(scopeView)}
            shownTab={shownTab}
            onOpenReference={openReference}
            onCloseLinked={() => select({ ...stay, ...run })}
            onOpenThread={(ref, thread) =>
              togglePane(ref, {
                thread: thread.threadId,
                ...(thread.environmentId === null ? {} : { env: thread.environmentId }),
              })
            }
            onOpenDefinitions={openAllDefinitions}
            onOpenDefinitionsOf={openDefinitions}
          />
        )}
      </div>
    </div>
  );
}
