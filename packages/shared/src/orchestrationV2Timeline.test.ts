import { NodeId, RunId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  createOrchestrationV2TurnItemVisibility,
  isOrchestrationV2TurnItemVisible,
  looksLikeInterimNarration,
} from "./orchestrationV2Timeline.ts";

const runId = RunId.make("run:timeline-visibility");
const nodeId = NodeId.make("node:timeline-visibility");
const otherRunId = RunId.make("run:timeline-visibility:other");
const otherNodeId = NodeId.make("node:timeline-visibility:other");
type VisibilityInput = Parameters<typeof createOrchestrationV2TurnItemVisibility>[0];

const ordinaryStatuses = [
  "preparing",
  "starting",
  "running",
  "waiting",
  "completed",
  "interrupted",
  "failed",
] as const;

describe.each([
  ["point", isOrchestrationV2TurnItemVisible],
  [
    "indexed",
    (input: Parameters<typeof isOrchestrationV2TurnItemVisible>[0]) =>
      createOrchestrationV2TurnItemVisibility(input)(input.item),
  ],
] as const)("%s timeline visibility", (_, isVisible) => {
  it("hides unpaired interruption results from superseded attempts", () => {
    expect(
      isVisible({
        item: { type: "run_interrupt_result", runId, nodeId },
        runs: [{ id: runId, status: "running" }],
        attempts: [{ runId, rootNodeId: nodeId, status: "superseded" }],
        items: [{ type: "run_interrupt_result", runId, nodeId }],
      }),
    ).toBe(false);
  });

  it.each([
    { status: "running", visible: true },
    { status: "rolled_back", visible: false },
  ] as const)(
    "keeps paired superseded results unless the run is rolled back ($status)",
    ({ status, visible }) => {
      expect(
        isVisible({
          item: { type: "run_interrupt_result", runId, nodeId },
          runs: [{ id: runId, status }],
          attempts: [{ runId, rootNodeId: nodeId, status: "superseded" }],
          items: [
            { type: "run_interrupt_request", runId, nodeId },
            { type: "run_interrupt_result", runId, nodeId },
          ],
        }),
      ).toBe(visible);
    },
  );

  it("keeps interruption results from terminal attempts without a request", () => {
    expect(
      isVisible({
        item: { type: "run_interrupt_result", runId, nodeId },
        runs: [{ id: runId, status: "interrupted" }],
        attempts: [{ runId, rootNodeId: nodeId, status: "interrupted" }],
        items: [{ type: "run_interrupt_result", runId, nodeId }],
      }),
    ).toBe(true);
  });

  it.each<{
    status: VisibilityInput["runs"][number]["status"];
    startedAt?: string;
    hidden: string[];
  }>([
    ...ordinaryStatuses.map((status) => ({ status, hidden: [] })),
    { status: "queued", hidden: ["queued"] },
    { status: "cancelled", hidden: ["queued"] },
    { status: "cancelled", startedAt: "2026-11-23T06:11:54.535Z", hidden: [] },
    {
      status: "rolled_back",
      hidden: ["queued", "start", "steer", "promoted", "legacy", "assistant", "request", "result"],
    },
  ])(
    "keeps the correct transcript rows for $status runs (started $startedAt)",
    ({ status, startedAt, hidden }) => {
      const rows = [
        { id: "queued", type: "user_message", inputIntent: "queued_turn", runId, nodeId },
        { id: "start", type: "user_message", inputIntent: "turn_start", runId, nodeId },
        { id: "steer", type: "user_message", inputIntent: "steer", runId, nodeId },
        {
          id: "promoted",
          type: "user_message",
          inputIntent: "promoted_queued_to_steer",
          runId,
          nodeId,
        },
        { id: "legacy", type: "user_message", runId, nodeId },
        { id: "assistant", type: "assistant_message", inputIntent: "queued_turn", runId, nodeId },
        { id: "request", type: "run_interrupt_request", runId, nodeId },
        { id: "result", type: "run_interrupt_result", runId, nodeId },
        { id: "null", type: "user_message", inputIntent: "queued_turn", runId: null, nodeId },
        {
          id: "missing",
          type: "user_message",
          inputIntent: "queued_turn",
          runId: otherRunId,
          nodeId,
        },
      ] satisfies ReadonlyArray<VisibilityInput["items"][number] & { id: string }>;
      const input = {
        runs: [
          {
            id: runId,
            status,
            ...(startedAt === undefined ? {} : { startedAt: DateTime.makeUnsafe(startedAt) }),
          },
        ],
        attempts: [],
        items: rows,
      } satisfies VisibilityInput;
      expect(rows.filter((item) => isVisible({ ...input, item })).map((item) => item.id)).toEqual(
        [
          "queued",
          "start",
          "steer",
          "promoted",
          "legacy",
          "assistant",
          "request",
          "result",
          "null",
          "missing",
        ].filter((id) => !hidden.some((hiddenId) => hiddenId === id)),
      );
    },
  );

  it.each([
    { name: "unpaired", runId, nodeId, requests: [], visible: false },
    { name: "other run", runId: otherRunId, nodeId, requests: [], visible: true },
    {
      name: "unknown root",
      runId,
      nodeId: NodeId.make("node:unknown"),
      requests: [],
      visible: true,
    },
    { name: "other request", runId, nodeId, requests: [otherRunId], visible: false },
    { name: "paired request", runId, nodeId, requests: [runId], visible: true },
  ] satisfies ReadonlyArray<{
    name: string;
    runId: VisibilityInput["items"][number]["runId"];
    nodeId: VisibilityInput["items"][number]["nodeId"];
    requests: VisibilityInput["items"][number]["runId"][];
    visible: boolean;
  }>)("matches superseded roots and requests for $name results", (row) => {
    const item = { type: "run_interrupt_result", runId: row.runId, nodeId: row.nodeId } as const;
    const requests = row.requests.map((requestRunId) => ({
      type: "run_interrupt_request" as const,
      runId: requestRunId,
      nodeId: otherNodeId,
    }));
    for (const items of [
      [...requests, item],
      [item, ...requests],
    ]) {
      expect(
        isVisible({
          item,
          runs: [],
          attempts: [
            { runId, rootNodeId: nodeId, status: "superseded" },
            { runId, rootNodeId: otherNodeId, status: "superseded" },
          ],
          items,
        }),
      ).toBe(row.visible);
    }
  });

  it("hides superseded empty usage-limit retry runs while keeping the latest retry, runs with work, and user steers", () => {
    const run1 = RunId.make("run:orig");
    const run2 = RunId.make("run:retry-1");
    const run3 = RunId.make("run:retry-2-worked");
    const run4 = RunId.make("run:retry-3-empty");
    const run5 = RunId.make("run:retry-4-steered");
    const run6 = RunId.make("run:retry-5-latest");
    const runs = [
      { id: run1, status: "failed" as const },
      { id: run2, status: "failed" as const, usageLimitContinuationOfRunId: run1 },
      { id: run3, status: "failed" as const, usageLimitContinuationOfRunId: run2 },
      { id: run4, status: "failed" as const, usageLimitContinuationOfRunId: run3 },
      { id: run5, status: "failed" as const, usageLimitContinuationOfRunId: run4 },
      { id: run6, status: "failed" as const, usageLimitContinuationOfRunId: run5 },
    ];
    const items = [
      {
        id: "r1-msg",
        type: "user_message" as const,
        inputIntent: "turn_start" as const,
        runId: run1,
        nodeId,
      },
      { id: "r1-err", type: "error" as const, runId: run1, nodeId },
      {
        id: "r2-msg",
        type: "user_message" as const,
        inputIntent: "turn_start" as const,
        runId: run2,
        nodeId,
      },
      { id: "r2-handoff", type: "handoff" as const, runId: run2, nodeId },
      { id: "r2-err", type: "error" as const, runId: run2, nodeId },
      {
        id: "r3-msg",
        type: "user_message" as const,
        inputIntent: "turn_start" as const,
        runId: run3,
        nodeId,
      },
      { id: "r3-tool", type: "command_execution" as const, runId: run3, nodeId },
      { id: "r3-err", type: "error" as const, runId: run3, nodeId },
      {
        id: "r4-msg",
        type: "user_message" as const,
        inputIntent: "turn_start" as const,
        runId: run4,
        nodeId,
      },
      { id: "r4-compact", type: "compaction" as const, runId: run4, nodeId },
      { id: "r4-err", type: "error" as const, runId: run4, nodeId },
      {
        id: "r5-msg",
        type: "user_message" as const,
        inputIntent: "turn_start" as const,
        runId: run5,
        nodeId,
      },
      {
        id: "r5-steer",
        type: "user_message" as const,
        inputIntent: "steer" as const,
        runId: run5,
        nodeId,
      },
      { id: "r5-err", type: "error" as const, runId: run5, nodeId },
      {
        id: "r6-msg",
        type: "user_message" as const,
        inputIntent: "turn_start" as const,
        runId: run6,
        nodeId,
      },
      { id: "r6-err", type: "error" as const, runId: run6, nodeId },
    ];
    expect(
      items.filter((item) => isVisible({ item, runs, attempts: [], items })).map((item) => item.id),
    ).toEqual([
      "r1-msg",
      "r1-err",
      "r3-msg",
      "r3-tool",
      "r3-err",
      "r5-msg",
      "r5-steer",
      "r5-err",
      "r6-msg",
      "r6-err",
    ]);
  });
});

describe("looksLikeInterimNarration", () => {
  it.each([
    ["Let me check the changed files.", true],
    ["I'm still running the build.", true],
    ["Let me know if you want changes.", false],
    ["Let me summarise: the build passes.", false],
    ["No files were changed.", false],
  ])("%j is narration: %s", (text, expected) => {
    expect(looksLikeInterimNarration(text)).toBe(expected);
  });
});
