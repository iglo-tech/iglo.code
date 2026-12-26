import type { WorkflowRunsSnapshot } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";
import { workflowRunState } from "@t3tools/client-runtime/workflows";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";

import {
  workflowInboxNext,
  workflowInboxRows,
  workflowFleet,
  workflowInboxQueue,
  type WorkflowServer,
} from "./workflowInbox.logic";
import { sidebarWorkflowAskProjectKeys, sidebarWorkflowEntries } from "../sidebar/sidebarWorkflows";

const run = (runId: string, title: string, url: string) => ({
  runId,
  workflow: url.includes("/pull/") ? "pr-review" : "issue-triage",
  version: 1,
  title,
  status: "waiting" as const,
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  subject: { kind: "url", key: url, address: url, title: "", url },
  startedAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  endedAt: null,
});
const question = (runId: string, askedAt: string, kind: string) => ({
  runId,
  name: "ask",
  request: { title: `${runId}?`, choices: ["Yes", "No"] },
  kind,
  askedAt,
  thread: null,
});
const snapshot: WorkflowRunsSnapshot = {
  workflows: [],
  runs: [
    run("a", "#1 Crash on start", "https://example.com/o/r/issues/1"),
    run("b", "PR #2 Fix crash", "https://example.com/o/r/pull/2"),
    run("c", "#3 Slow diff", "https://example.com/o/r/issues/3"),
  ],
  questions: [
    question("a", "2026-12-01T10:00:00.000Z", "bug"),
    question("b", "2026-12-01T11:00:00.000Z", "merge"),
    question("c", "2026-12-01T12:00:00.000Z", "bug"),
  ],
};
const laptop = EnvironmentId.make("laptop");
const rows = workflowInboxRows(laptop, snapshot);
const keys = (list: ReadonlyArray<{ readonly key: string }>) => list.map((row) => row.key);

describe("workflow inbox queue", () => {
  it("reads a subject's kind before its address, and only the address's path, even where URL.parse is missing", () => {
    const issueUrl = "https://github.com/acme/app/issues/7?next=/pull/8";
    const pageUrl = "https://example.com/report?next=/pull/8#/issues/9";
    const parse = URL.parse;
    Reflect.deleteProperty(URL, "parse");
    try {
      const typed = workflowInboxRows(laptop, {
        workflows: [],
        runs: [
          {
            ...run("a", "Issue", issueUrl),
            subject: { ...run("a", "", issueUrl).subject, kind: "issue" },
          },
          run("b", "Page", pageUrl),
          run("c", "PR", "https://github.com/acme/app/pull/8"),
          run("d", "Broken", "not a url /pull/8"),
        ],
        questions: ["a", "b", "c", "d"].map((id) =>
          question(id, "2026-12-01T10:00:00.000Z", "bug"),
        ),
      });
      expect(typed.map((row) => row.item)).toEqual(["issue", "other", "pr", "other"]);
    } finally {
      URL.parse = parse;
    }
  });

  it("advances to the next open row, then back, then to nothing at the end", () => {
    const [a, b, c] = keys(rows) as [string, string, string];
    expect(workflowInboxNext(rows, a, (key) => key !== a)).toBe(b);
    // The last row resolved: the nearest open one before it.
    expect(workflowInboxNext(rows, c, (key) => key === a)).toBe(a);
    expect(workflowInboxNext(rows, c, () => false)).toBeNull();
  });
});

it("lists a paused workflow once for its project despite snoozed retries on another host", () => {
  const environmentId = EnvironmentId.make("origin");
  const remote = EnvironmentId.make("worker");
  const paused = {
    ...run("r", "#172", "https://example.com/o/r/issues/172"),
    status: "paused" as const,
    detail: "Claude limit",
    resumesAt: null,
  };
  const wake = "2026-12-01T14:00:00.000Z";
  const attempts = ["a", "b"].map((id) => ({
    id: ThreadId.make(id),
    environmentId: remote,
    projectId: ProjectId.make("p"),
    workflowRun: { environmentId, runId: "r", step: "understand", workflow: paused.workflow },
    archivedAt: null,
    snoozedUntil: wake,
  }));
  const sources = [
    { environmentId, runs: [paused] },
    { environmentId: remote, runs: [paused] },
  ];
  const known = new Set(["origin:p", "worker:p"]);
  const entries = (scope: ReadonlySet<string> | null) =>
    sidebarWorkflowEntries(sources, attempts, known, scope, paused.startedAt);
  expect(entries(new Set(["worker:p"]))).toMatchObject([
    { environmentId, run: paused, agentWakes: [wake] },
    // The same run id on the other host has no threads, so its project is unknown.
    { environmentId: remote, agentWakes: [] },
  ]);
  expect(entries(new Set(["origin:p"]))).toMatchObject([{ environmentId: remote }]);
  expect(entries(null)).toHaveLength(2);

  const issue = {
    ...paused,
    subject: {
      ...paused.subject,
      kind: "issue",
      key: "172",
      address: { projectId: "p", tracker: "github", scope: "o/r", key: "172" },
    },
  };
  const beforeFirstStep = sidebarWorkflowEntries(
    [
      { environmentId, runs: [issue] },
      { environmentId: remote, runs: [issue] },
    ],
    [],
    known,
    new Set(["origin:p"]),
    paused.startedAt,
  );
  expect(beforeFirstStep).toMatchObject([{ environmentId, run: issue }]);
});

it("lists a run started from a thread under that thread's project until it says more", () => {
  const environmentId = EnvironmentId.make("origin");
  const { subject: _subject, ...bare } = run("r", "Nightly", "https://example.com/o/r/issues/1");
  const started = { ...bare, originProjectId: "a" };
  const listed = (
    entry: Parameters<typeof sidebarWorkflowEntries>[0][number]["runs"][number],
    scope: string,
  ) =>
    sidebarWorkflowEntries(
      [{ environmentId, runs: [entry] }],
      [],
      new Set(["origin:a", "origin:b"]),
      new Set([scope]),
      bare.startedAt,
    ).map(({ projectKey }) => projectKey);
  expect(listed(started, "origin:a")).toEqual(["origin:a"]);
  expect(listed(started, "origin:b")).toEqual([]);

  const address = { projectId: "b", tracker: "github", scope: "o/r", key: "1" };
  const about = {
    ...started,
    subject: { kind: "issue", key: "1", address, title: "", url: null },
  };
  expect(listed(about, "origin:a")).toEqual([]);
  expect(listed(about, "origin:b")).toEqual(["origin:b"]);
});

it("says a run needs you in the sidebar only while it or a run it invoked asks", () => {
  const environmentId = EnvironmentId.make("origin");
  const page = "https://example.com/o/r/issues/1";
  const runs = [
    { ...run("asks", "Asks", page), asks: true, originProjectId: "p" },
    { ...run("parent", "Invoked one that asks", page), detail: "smoke" },
    { ...run("child", "Asks below", page), asks: true, parentRunId: "parent" },
    { ...run("holds", "Invoked one that failed", page), detail: "build" },
    { ...run("failed", "Failed below", page), status: "paused" as const, parentRunId: "holds" },
    { ...run("check", "Waits for a check", page), detail: "wait ci" },
    { ...run("sleep", "Sleeps", page), detail: "sleep night" },
  ];
  const sources = [{ environmentId, runs }];
  const known = new Set(["origin:p"]);
  const words = sidebarWorkflowEntries(sources, [], known, null, page).map(({ run, node }) => [
    run.runId,
    workflowRunState(node).word,
  ]);
  expect(Object.fromEntries(words)).toEqual({
    asks: "Needs you",
    parent: "Needs you",
    child: "Needs you",
    holds: "Paused",
    failed: "Paused",
    check: "Waiting",
    sleep: "Sleeping",
  });
  // One question is counted once, for the run that asks it.
  expect(sidebarWorkflowAskProjectKeys(sources, [], known)).toEqual(["origin:p", null]);
});

it("lists an unsettled run in every project scope while its project is unknown", () => {
  const environmentId = EnvironmentId.make("origin");
  const { subject, ...bare } = run("r", "Nightly", "https://example.com/o/r/issues/172");
  const inDeletedProject = {
    ...bare,
    runId: "deleted",
    subject: {
      ...subject,
      kind: "issue",
      address: { projectId: "gone", tracker: "github", scope: "o/r", key: "172" },
    },
  };
  const settled = { ...bare, runId: "done", status: "completed" as const };
  const entries = sidebarWorkflowEntries(
    [{ environmentId, runs: [bare, inDeletedProject, settled] }],
    [],
    new Set(["origin:p"]),
    new Set(["origin:p"]),
    bare.startedAt,
  );
  expect(entries.map((entry) => [entry.run.runId, entry.projectKey])).toEqual([
    ["r", undefined],
    ["deleted", undefined],
  ]);
});

it("lists the runs of every server read so far by time, telling equal run ids apart", () => {
  const at = (hour: number) => `2026-12-01T${hour}:00:00.000Z`;
  const page = "https://example.com/o/r/issues/1";
  const ended = (runId: string, title: string, hour: number) => ({
    ...run(runId, title, page),
    status: "completed" as const,
    updatedAt: at(hour),
    endedAt: at(hour),
  });
  const running = (runId: string, title: string, hour: number) => ({
    ...run(runId, title, page),
    status: "running" as const,
    startedAt: at(hour),
    updatedAt: at(hour),
  });
  const server = (
    id: string,
    status: WorkflowServer["status"],
    snapshot: WorkflowRunsSnapshot | null,
  ): WorkflowServer => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    status,
    snapshot,
    error: null,
  });
  const fleet = workflowFleet([
    server("laptop", "ready", {
      workflows: [],
      runs: [
        ended("1", "Laptop late", 14),
        run("2", "Laptop asks", page),
        ended("3", "Early", 11),
        running("4", "Laptop runs", 13),
      ],
      questions: [question("2", at(12), "bug")],
    }),
    server("tower", "away", {
      workflows: [],
      runs: [
        ended("1", "Tower noon", 12),
        run("2", "Tower asks", page),
        running("4", "Tower runs", 15),
      ],
      questions: [question("2", at(11), "bug")],
    }),
    server("cloud", "loading", null),
  ]);
  expect(fleet.runs.map(({ node }) => node.run.title)).toEqual([
    "Laptop asks",
    "Tower asks",
    "Tower runs",
    "Laptop runs",
    "Laptop late",
    "Tower noon",
    "Early",
  ]);
  expect(fleet.nodeByKey.size).toBe(7);
  expect(fleet.workflowNames).toEqual(["issue-triage"]);
  const queue = workflowInboxQueue(
    fleet.questions,
    [],
    { text: "", kind: null, sort: "oldest" },
    () => undefined,
  );
  expect(queue.map(({ environmentId }) => environmentId)).toEqual(["tower", "laptop"]);
  expect(new Set(keys(queue)).size).toBe(2);
});
