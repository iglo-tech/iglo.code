import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowRunReference, WorkflowRunSubject } from "@t3tools/contracts/workflow";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, ExternalLinkIcon, Maximize2Icon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import type { WorkflowPaneTab } from "./workflowPane.logic";
import { useOpenReferencePage, WorkflowReferencePanel } from "./WorkflowReferences";
import WorkflowThreadPane from "./WorkflowThreadPane";

export const isEditable = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

// Widgets whose own keys include letters, by type-ahead or typing.
export const LETTER_WIDGETS =
  "[role=combobox],[role=listbox],[role=menu],[role=menubar],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=grid],[role=tree],[role=treegrid],[role=slider],[role=spinbutton],[role=textbox],[role=searchbox],[role=application]";

/** Whether `tab`, open over a run or question, shows `reference`. */
export const showsReference = (tab: WorkflowPaneTab | null, reference: WorkflowRunSubject) => {
  if (tab === null) return false;
  if ("thread" in tab) {
    const address = reference.address as { readonly threadId?: unknown } | null;
    return reference.kind === "thread" && address?.threadId === tab.thread;
  }
  return tab.kind === reference.kind && tab.key === reference.key;
};

/** A run on its own page, or in the list's detail: the one run detail, under any linked item. */
export function RunLayer({
  boxRef,
  scrollRef,
  covered,
  focusDefault = false,
  children,
}: {
  readonly boxRef: React.RefObject<HTMLDivElement | null>;
  readonly scrollRef: (element: HTMLDivElement | null) => void;
  /** A linked item is open over it, so its controls are out of reach. */
  readonly covered: boolean;
  /** Where the page puts focus back, when no list beside the run takes it. */
  readonly focusDefault?: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  return (
    // Its own stacking context: the timeline's marks must not show through a layer over it.
    <div
      ref={boxRef}
      inert={covered}
      className="absolute inset-0 isolate z-10 flex flex-col bg-background"
    >
      <div
        ref={scrollRef}
        role="region"
        tabIndex={-1}
        aria-label={gt`The run`}
        data-workspace-focus-default={focusDefault || undefined}
        className="@container/feed min-h-0 flex-1 overflow-y-auto outline-none"
      >
        {children}
      </div>
    </div>
  );
}

/**
 * A linked item in the Issues, Pull requests or chat view's own panel, over the question it
 * belongs to, with the way back above it.
 */
export function LinkedViewer({
  environmentId,
  tab,
  reference,
  problem,
  runProblem,
  boxRef,
  scrollRef,
  backTo,
  onBack,
}: {
  readonly environmentId: EnvironmentId;
  readonly tab: WorkflowPaneTab;
  /** What lies under the item, which Back returns to. */
  readonly backTo: "run" | "question";
  /** Null until the run's references load, or when the run has no such item. */
  readonly reference: WorkflowRunSubject | null;
  /** Why the item cannot show, once known: no run named, the run not loading, or no such item. */
  readonly problem: string | null;
  /** The link names no run, or one that is not here: nothing it opens belongs to anything. */
  readonly runProblem: string | null;
  readonly boxRef: React.RefObject<HTMLDivElement | null>;
  /** The scrolling body, which takes focus so the item can be read and tabbed through. */
  readonly scrollRef: (element: HTMLDivElement | null) => void;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const openReferencePage = useOpenReferencePage(environmentId);
  // A subject read from the run list says nothing of its state; the panel only shows one it has.
  const full: WorkflowRunReference | null =
    reference === null ? null : { state: null, steps: [], origin: "step", ...reference };
  const openPage = full === null ? null : openReferencePage(full);
  return (
    <div ref={boxRef} className="absolute inset-0 isolate z-20 flex flex-col bg-background">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b px-2">
        <Button size="compact" variant="ghost" onClick={onBack}>
          <ArrowLeftIcon aria-hidden />
          {backTo === "run" ? <T>Back to run</T> : <T>Back to question</T>}
          <Kbd>Esc</Kbd>
        </Button>
        <span className="flex-1" />
        {openPage === null ? null : (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Open on its own page`}
            onClick={openPage}
          >
            <Maximize2Icon />
          </Button>
        )}
        {reference?.url == null ? null : (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Open on the web`}
            render={<a href={reference.url} target="_blank" rel="noreferrer" />}
          >
            <ExternalLinkIcon />
          </Button>
        )}
      </div>
      <div
        ref={scrollRef}
        role="region"
        tabIndex={-1}
        aria-label={gt`Linked item`}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto outline-none"
      >
        {"thread" in tab && runProblem === null ? (
          <WorkflowThreadPane
            key={tab.thread}
            viaEnvironmentId={environmentId}
            threadRef={scopeThreadRef(
              tab.env === undefined ? environmentId : EnvironmentId.make(tab.env),
              ThreadId.make(tab.thread),
            )}
          />
        ) : full === null ? (
          <p className="p-4 text-xs text-muted-foreground" role="status">
            {problem ?? <T>Loading…</T>}
          </p>
        ) : (
          <WorkflowReferencePanel
            key={`${full.kind}:${full.key}`}
            environmentId={environmentId}
            reference={full}
          />
        )}
      </div>
    </div>
  );
}
