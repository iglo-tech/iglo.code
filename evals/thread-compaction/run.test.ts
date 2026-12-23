import { expect, test } from "vite-plus/test";
import { ProviderInstanceId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { renderThreadCheckpoint } from "../../apps/server/src/orchestration-v2/ContextHandoffDelivery.ts";
import {
  fitCheckpoint,
  prepareCheckpointInput,
} from "../../apps/server/src/orchestration-v2/threadCheckpoint.ts";
import { cases } from "./cases.ts";
import { grade } from "./grade.ts";

test.each(cases)("preserves checkpoint continuity for $id", (fixture) => {
  const row = grade(fixture);
  expect(Object.entries(row.checks).filter(([, pass]) => !pass)).toEqual([]);
});

test("rejects stale, unsupported and incomplete claims", () => {
  const fixture = cases[0];
  const stale = grade(fixture, fixture.firstReply);
  expect(stale.checks.completedWork).toBe(false);
  expect(stale.checks.nextAction).toBe(false);
  const unsupported = grade(fixture, [
    ...fixture.reply,
    { section: "next", text: "Merge now.", sources: ["invented"] },
  ]);
  expect(unsupported.checks.citedDecision).toBe(false);
});

test("keeps a whole decision and all its citations under pressure from references", () => {
  const sources = Array.from(
    { length: 8 },
    (_, index) => `turn-item:message:00000000-0000-4000-8000-00000000000${index}`,
  );
  const goal = { section: "goal", text: "Validate the export.", sources: [sources[0]!] } as const;
  const decision = {
    section: "decision",
    text: "Background. ".repeat(85) + "Publish only after a second review.",
    sources,
  } as const;
  const noise = Array.from({ length: 40 }, (_, index) => ({
    section: "reference" as const,
    text: `Probe ${index}`,
    sources,
  }));
  const known = new Set(sources);
  const fitted = fitCheckpoint([goal, ...noise, decision], known);
  if (!fitted) throw new Error("Missing fitted entries");
  const delivered = renderThreadCheckpoint({
    entries: fitted,
    originals: [],
    state: "{}",
    prefix: "fixture",
    fingerprint: "fixture",
    modelSelection: { instanceId: ProviderInstanceId.make("fixture"), model: "fixture" },
  });
  expect(delivered).toContain(JSON.stringify(decision));
  expect(delivered).not.toContain("Probe 39");
  expect(fitCheckpoint([goal, { ...decision, sources: [] }], known)).toBeUndefined();
  expect(
    fitCheckpoint(
      [goal, ...noise, { section: "reference", text: "Bogus", sources: ["invented"] }],
      known,
    ),
  ).toBeUndefined();
});

test("segments a human message without gaps, duplicate segments, or broken Unicode", () => {
  const initial = cases[2].initial;
  const brief = initial.find(({ message }) => message.itemId === "long-brief")!;
  const extended = {
    ...brief,
    message: { ...brief.message, text: brief.message.text.repeat(8) },
  };
  const input = prepareCheckpointInput(
    initial.map((event) => (event === brief ? extended : event)),
    undefined,
    true,
  );
  if (!input) throw new Error("Missing checkpoint");
  const segments = input.chunks.flatMap((chunk) =>
    chunk
      .filter(({ id }) => id === brief.message.itemId)
      .map(({ line }) => JSON.parse(line) as { offset: number; text: string }),
  );
  expect(
    input.chunks.filter((chunk) => chunk.some(({ id }) => id === brief.message.itemId)).length,
  ).toBeGreaterThan(1);
  let offset = 0;
  for (const segment of segments) {
    expect(segment.offset).toBe(offset);
    expect(segment.text.isWellFormed()).toBe(true);
    offset += segment.text.length;
  }
  expect(segments.map(({ text }) => text).join("")).toBe(extended.message.text);
});

test("bounds exact references for 60 long IDs and retains their source threads", () => {
  const brief = cases[2].initial[0]!;
  const threads = [
    ThreadId.make("acme/root"),
    ThreadId.make("acme/fork"),
    ThreadId.make("acme/child"),
  ];
  const events = Array.from({ length: 60 }, (_, index) => ({
    ...brief,
    message: {
      ...brief.message,
      threadId: threads[Math.floor(index / 20)]!,
      itemId: TurnItemId.make(`rule-${index}-${"x".repeat(110)}`),
    },
  }));
  const input = prepareCheckpointInput(events, undefined, true);
  if (!input) throw new Error("Missing checkpoint");
  expect(input.humanSources.map(({ threadId }) => threadId)).toEqual(threads);
  const exact = input.humanSources.flatMap(({ threadId, itemIds }) =>
    itemIds.map((id) =>
      events.some(({ message }) => message.threadId === threadId && message.itemId === id),
    ),
  );
  expect(exact.every(Boolean)).toBe(true);
  expect(exact.length + input.humanSourcesToPage).toBe(input.omitted);
  expect(input.humanSourcesToPage).toBeGreaterThan(40);
  expect(Buffer.byteLength(JSON.stringify(input.humanSources))).toBeLessThan(1_200);
});
