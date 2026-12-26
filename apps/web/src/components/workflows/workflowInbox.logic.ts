import {
  readWorkflowQuestion,
  type WorkflowRunNode,
  workflowReferenceIssue,
  workflowReferenceLabel,
  workflowReferencePullRequest,
  workflowReferenceThreadId,
  type WorkflowQuestionView,
  allWorkflowRunNodes,
  groupWorkflowRuns,
  listedWorkflowRuns,
  workflowRunLists,
} from "@t3tools/client-runtime/workflows";
import {
  workflowQuestionKey,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowRunSubject,
  type WorkflowRunsSnapshot,
} from "@t3tools/contracts/workflow";
import { foldSearchText } from "@t3tools/shared/path";
import { parseUrl } from "@t3tools/shared/url";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

/** A run of any connected server. Run ids are only unique on their own server. */
export interface WorkflowRunRef {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
}

export const workflowRunKey = ({ environmentId, runId }: WorkflowRunRef) =>
  JSON.stringify([environmentId, runId]);

/** One server's runs, as far as they have been read. */
export interface WorkflowServer {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** Null until its list is first read. */
  readonly snapshot: WorkflowRunsSnapshot | null;
  /** `away` keeps what was read before; `failed` is connected but could not list its runs. */
  readonly status: "ready" | "loading" | "away" | "failed";
  readonly error: string | null;
}

/** A question open on a run: what a row is decided by. */
export interface WorkflowInboxAsk {
  /** The question's key across servers, which its draft, answer and progress are kept under. */
  readonly key: string;
  readonly question: WorkflowQuestion;
  readonly view: WorkflowQuestionView;
  /** The question's kind, or "" for one asked without one. */
  readonly kind: string;
}

/**
 * A row of the list, in either scope: an open question with its run under Needs you, a whole run
 * under All runs. Either way the same row, decided where it stands when it has an ask.
 */
export interface WorkflowInboxRow {
  readonly key: string;
  /** The server it runs on, where everything done to it is sent. */
  readonly environmentId: EnvironmentId;
  /** The run the row is: the one that asks under Needs you, the whole piece of work under All. */
  readonly runId: string;
  readonly run: WorkflowRun | null;
  readonly ask: WorkflowInboxAsk | null;
  readonly item: "issue" | "pr" | "other";
}

const workflowInboxAsk = (
  environmentId: EnvironmentId,
  question: WorkflowQuestion,
): WorkflowInboxAsk => ({
  key: JSON.stringify([environmentId, workflowQuestionKey(question)]),
  question,
  view: readWorkflowQuestion(question),
  kind: question.kind ?? "",
});

export type WorkflowInboxSort = "oldest" | "newest";

export interface WorkflowInboxFilter {
  readonly text: string;
  /** null for every kind. */
  readonly kind: string | null;
  readonly sort: WorkflowInboxSort;
}

const itemOf = (run: WorkflowRun | null): WorkflowInboxRow["item"] => {
  const subject = run?.subject;
  if (subject === undefined) return "other";
  if (subject.kind === "pullRequest") return "pr";
  if (subject.kind === "issue") return "issue";
  const path = subject.url === null ? "" : (parseUrl(subject.url)?.pathname ?? "");
  if (/\/pulls?\/\d+/.test(path)) return "pr";
  if (/\/issues\/\d+/.test(path)) return "issue";
  return "other";
};

export function workflowInboxRows(
  environmentId: EnvironmentId,
  snapshot: WorkflowRunsSnapshot,
): ReadonlyArray<WorkflowInboxRow> {
  const runs = new Map(snapshot.runs.map((run) => [run.runId, run]));
  return snapshot.questions.map((question) => {
    const run = runs.get(question.runId) ?? null;
    const ask = workflowInboxAsk(environmentId, question);
    return { key: ask.key, environmentId, runId: question.runId, run, ask, item: itemOf(run) };
  });
}

const firstQuestion = (node: WorkflowRunNode): WorkflowQuestion | undefined => {
  const own = node.questions[0];
  if (own !== undefined) return own;
  for (const child of node.children) {
    const question = firstQuestion(child);
    if (question !== undefined) return question;
  }
  return undefined;
};

/** All runs as rows: one per piece of work, with the first question open in it, if any. */
export function workflowInboxRunRow({ environmentId, node }: WorkflowFleetRun): WorkflowInboxRow {
  const question = firstQuestion(node);
  return {
    key: `run:${workflowRunKey({ environmentId, runId: node.run.runId })}`,
    environmentId,
    runId: node.run.runId,
    run: node.run,
    ask: question === undefined ? null : workflowInboxAsk(environmentId, question),
    item: itemOf(node.run),
  };
}

export interface WorkflowFleetRun {
  readonly environmentId: EnvironmentId;
  readonly node: WorkflowRunNode;
}

/** The runs of every server as one list, each server's as far as it has been read. */
export function workflowFleet(servers: ReadonlyArray<WorkflowServer>) {
  const read = servers.flatMap(({ environmentId, snapshot }) =>
    snapshot === null ? [] : [{ environmentId, snapshot }],
  );
  const nodeByKey = new Map<string, WorkflowRunNode>();
  const bands: ReadonlyArray<Array<WorkflowFleetRun>> = [[], [], []];
  const ranByWorkflow = new Map<string, boolean>();
  let skipped = 0;
  for (const { environmentId, snapshot } of read) {
    const groups = groupWorkflowRuns(snapshot.workflows, snapshot.runs, snapshot.questions);
    for (const node of allWorkflowRunNodes(groups)) {
      nodeByKey.set(workflowRunKey({ environmentId, runId: node.run.runId }), node);
    }
    const lists = workflowRunLists(groups);
    const notFinished = lists["needs-you"].length + lists.running.length;
    [lists["needs-you"], lists.running, lists.all.slice(notFinished)].forEach((nodes, band) =>
      bands[band]?.push(...nodes.map((node) => ({ environmentId, node }))),
    );
    for (const { name, neverRan } of groups.workflows) {
      ranByWorkflow.set(name, ranByWorkflow.get(name) === true || !neverRan);
    }
    skipped += listedWorkflowRuns(snapshot.runs, false).skipped;
  }
  return {
    nodeByKey,
    /** What needs a person, then what runs, then what ended; each newest change first. */
    runs: bands.flatMap((band) =>
      band.toSorted((left, right) =>
        right.node.run.updatedAt.localeCompare(left.node.run.updatedAt),
      ),
    ),
    questions: read.flatMap(({ environmentId, snapshot }) =>
      workflowInboxRows(environmentId, snapshot),
    ),
    /** The workflows that have run on any server, each name once. */
    workflowNames: [...ranByWorkflow]
      .flatMap(([name, ran]) => (ran ? [name] : []))
      .toSorted((left, right) => left.localeCompare(right)),
    skipped,
  };
}

/** The project a row shows, so its name finds it too. */
type ProjectNameOf = (row: WorkflowInboxRow) => string | undefined;

const matchesText = (row: WorkflowInboxRow, text: string, projectNameOf: ProjectNameOf) => {
  const words = foldSearchText(text.trim()).split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = foldSearchText(
    [
      row.ask?.view.title ?? "",
      row.run?.title ?? "",
      row.run?.workflow ?? "",
      projectNameOf(row) ?? "",
      ...(row.run?.tags ?? []),
    ].join(" "),
  );
  return words.every((word) => haystack.includes(word));
};

/** All runs as shown: in the order given, narrowed by the filter's words. */
export function workflowInboxRunList(
  rows: ReadonlyArray<WorkflowInboxRow>,
  text: string,
  projectNameOf: ProjectNameOf,
): ReadonlyArray<WorkflowInboxRow> {
  return rows.filter((row) => matchesText(row, text, projectNameOf));
}

/**
 * The queue as shown: `open` rows plus the rows answered this session, which keep their place so
 * the rows around them do not move when one is resolved.
 */
export function workflowInboxQueue(
  open: ReadonlyArray<WorkflowInboxRow>,
  answered: ReadonlyArray<WorkflowInboxRow>,
  filter: WorkflowInboxFilter,
  projectNameOf: ProjectNameOf,
): ReadonlyArray<WorkflowInboxRow> {
  const openKeys = new Set(open.map((row) => row.key));
  const rows = [...open, ...answered.filter((row) => !openKeys.has(row.key))];
  const matches = (row: WorkflowInboxRow) =>
    (filter.kind === null || row.ask?.kind === filter.kind) &&
    matchesText(row, filter.text, projectNameOf);
  const direction = filter.sort === "oldest" ? 1 : -1;
  return rows
    .filter(matches)
    .toSorted(
      (left, right) =>
        direction *
          (left.ask?.question.askedAt ?? "").localeCompare(right.ask?.question.askedAt ?? "") ||
        left.key.localeCompare(right.key),
    );
}

/**
 * Where the selection goes once `from` is resolved: the next open row after it in the queue as
 * shown, else the nearest open one before it, else nowhere (the queue is clear).
 */
export function workflowInboxNext(
  queue: ReadonlyArray<WorkflowInboxRow>,
  from: string,
  isOpen: (key: string) => boolean,
): string | null {
  const at = queue.findIndex((row) => row.key === from);
  if (at === -1) return queue.find((row) => isOpen(row.key))?.key ?? null;
  const after = queue.slice(at + 1).find((row) => isOpen(row.key));
  if (after !== undefined) return after.key;
  return queue.slice(0, at).findLast((row) => isOpen(row.key))?.key ?? null;
}

/** The open row `step` rows away from `from`, skipping answered ones; stays put at either end. */
export function workflowInboxStep(
  queue: ReadonlyArray<WorkflowInboxRow>,
  from: string | null,
  step: 1 | -1,
  isOpen: (key: string) => boolean,
): string | null {
  const openRows = queue.filter((row) => isOpen(row.key) || row.key === from);
  if (openRows.length === 0) return null;
  const at = from === null ? -1 : openRows.findIndex((row) => row.key === from);
  if (at === -1) return (step === 1 ? openRows[0] : openRows.at(-1))?.key ?? null;
  const next = Math.min(openRows.length - 1, Math.max(0, at + step));
  return openRows[next]?.key ?? null;
}

/** What a question links to: what opens beside the queue, and what only opens on the web. */
export interface WorkflowInboxLinks {
  /** Issues, pull requests and agent threads the app's own views open; the run's subject first. */
  readonly inApp: ReadonlyArray<WorkflowRunSubject>;
  readonly external: ReadonlyArray<{ readonly label: string; readonly url: string }>;
}

const opensInApp = (reference: WorkflowRunSubject) =>
  workflowReferenceIssue(reference) !== null ||
  workflowReferencePullRequest(reference) !== null ||
  workflowReferenceThreadId(reference) !== null;

/** The subject, when the app can open it beside the queue: what a moved selection follows. */
export function workflowInboxPrimaryLink(row: WorkflowInboxRow): WorkflowRunSubject | null {
  const subject = row.run?.subject;
  return subject !== undefined && opensInApp(subject) ? subject : null;
}

export function workflowInboxLinks(
  row: WorkflowInboxRow,
  references: ReadonlyArray<WorkflowRunSubject>,
): WorkflowInboxLinks {
  const seen = new Set<string>();
  const all = [...(row.run?.subject === undefined ? [] : [row.run.subject]), ...references].filter(
    (reference) => {
      const key = `${reference.kind}:${reference.key}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    },
  );
  const inApp = all.filter(opensInApp);
  const covered = new Set(
    inApp.flatMap((reference) => (reference.url === null ? [] : [reference.url])),
  );
  const external: Array<{ readonly label: string; readonly url: string }> = [];
  const addExternal = (label: string, url: string) => {
    if (covered.has(url)) return;
    covered.add(url);
    external.push({ label, url });
  };
  for (const reference of all) {
    if (!opensInApp(reference) && reference.url !== null) {
      addExternal(workflowReferenceLabel(reference), reference.url);
    }
  }
  for (const link of row.ask?.view.links ?? []) addExternal(link.label, link.url);
  return { inApp, external };
}
