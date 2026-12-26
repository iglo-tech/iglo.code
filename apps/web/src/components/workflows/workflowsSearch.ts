import type { WorkflowPaneState } from "./workflowPane.logic";

export interface WorkflowsSearch extends WorkflowPaneState {
  readonly env?: string | undefined;
  readonly run?: string | undefined;
  /** The list to return to from a file, which always opens on its own server. */
  readonly definitions?: boolean | "all" | undefined;
  readonly file?: string | undefined;
  /** The page of all runs, or of only those that need you. Without it, `run` opens on its own. */
  readonly view?: "all" | "queue" | undefined;
  /** In a view, the picked question's run shows in place of the question. */
  readonly detail?: "run" | undefined;
}

/** The run the address opens on its own, or null where it opens the runs or the definitions. */
export const openedWorkflowRunId = (search: WorkflowsSearch): string | null =>
  search.run === undefined ||
  search.view !== undefined ||
  Boolean(search.definitions) ||
  search.file !== undefined
    ? null
    : search.run;
