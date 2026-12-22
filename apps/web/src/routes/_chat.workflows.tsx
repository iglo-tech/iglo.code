import { graphemePrefix } from "@t3tools/shared/graphemes";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { createFileRoute } from "@tanstack/react-router";

import { readWorkflowPane } from "../components/workflows/workflowPane.logic";
import { WorkflowsPage } from "../components/workflows/WorkflowsPage";
import type { WorkflowsSearch } from "../components/workflows/workflowsSearch";

const PARAM_MAX = 200;

const sliceParam = (value: unknown) => {
  if (typeof value !== "string") return undefined;
  let sliced = value;
  if (value.length > PARAM_MAX) {
    let end = graphemePrefix(value, PARAM_MAX).length;
    // A blank whole-cluster prefix falls back to the code-point cut, so a nonblank explicit env stays explicit.
    if (!value.slice(0, end).trim()) {
      end = splitsSurrogatePair(value, PARAM_MAX) ? PARAM_MAX - 1 : PARAM_MAX;
    }
    sliced = value.slice(0, end);
  }
  return sliced.trim() ? sliced : undefined;
};

export const Route = createFileRoute("/_chat/workflows")({
  validateSearch: (raw: Record<string, unknown>): WorkflowsSearch => ({
    // Always set so a number or blank in the URL cannot fall through from the unvalidated search.
    env: sliceParam(raw.env),
    run: sliceParam(raw.run),
    ...readWorkflowPane(raw.pane, raw.tab),
    // All always set for the same reason: a view or the definitions decide whether a run opens on
    // its own.
    view: raw.view === "queue" || raw.view === "all" ? raw.view : undefined,
    detail: raw.detail === "run" ? "run" : undefined,
    definitions:
      raw.definitions === "all"
        ? "all"
        : raw.definitions === true || raw.definitions === "true"
          ? true
          : undefined,
    // Kept whole: a cut name would open, and save over, a different file.
    file: typeof raw.file === "string" && raw.file.trim() ? raw.file : undefined,
  }),
  component: WorkflowsPage,
});
