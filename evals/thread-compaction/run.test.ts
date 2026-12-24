import { expect, test } from "vite-plus/test";
import { historyCost, renderHistory } from "@t3tools/provider-core/server/handoffBudget";
import type { ThreadCheckpointEntry } from "@t3tools/provider-core/server/textGeneration";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { renderThreadCheckpoint } from "../../apps/server/src/orchestration-v2/ContextHandoffDelivery.ts";
import {
  checkpointPrompt,
  fitCheckpoint,
  prepareCheckpointInput,
} from "../../apps/server/src/orchestration-v2/threadCheckpoint.ts";
import { cases, item, reportHistory } from "./cases.ts";
import { grade } from "./grade.ts";

test.each(cases)("preserves checkpoint continuity for $id", (fixture) => {
  const row = grade(fixture);
  expect(Object.entries(row.checks).filter(([, pass]) => !pass)).toEqual([]);
});

test("counts only missing or excerpted evidence as omitted across checkpoints", () => {
  const command = "Command: check\nExit code: 0\n";
  const initial = [
    item(1, "request", "Check docs.", "user_message"),
    item(2, "check", command + "x".repeat(1_000), "command_execution"),
  ];
  const first = prepareCheckpointInput(initial, undefined, true)!;
  expect(first.omitted).toBe(0);

  const next = prepareCheckpointInput(
    [
      ...initial,
      item(3, "log", "x".repeat(24_000), "dynamic_tool"),
      item(4, "approval", "Read docs?", "approval_request"),
      item(5, "tool", "Docs found.", "dynamic_tool"),
      item(6, "recheck", command + "x".repeat(16), "command_execution"),
    ],
    { through: 2, tail: first.reserved },
    true,
  )!;
  expect(next.originals).toHaveLength(5);
  expect(next.originals[1]).toContain('"excerpted":true');
  expect(next.omitted).toBe(2);
});

test("keeps exits and output-centered evidence for long commands with full identifiers", () => {
  const fixture = cases.find(({ id }) => id === "delegated-brief-and-command-evidence")!;
  const command =
    "vp test run packages/codec/src/parser/Compatibility.test.ts packages/codec/src/parser/LegacyEscaping.test.ts packages/codec/src/parser/Unicode.test.ts";
  const initial = fixture.initial.map((event) => {
    if (!event.message.itemId.startsWith("probe-")) return event;
    const index = event.message.itemId.slice(-1);
    return {
      ...event,
      message: {
        ...event.message,
        threadId: ThreadId.make("00000000-0000-4000-8000-000000000001"),
        runId: RunId.make("00000000-0000-4000-8000-000000000002"),
        itemId: TurnItemId.make(`turn-item:command:00000000-0000-4000-8000-00000000000${index}`),
        text: event.message.text.replace("probe ", command + " --case "),
      },
    };
  });
  const input = prepareCheckpointInput(initial, undefined, true)!;
  for (let index = 0; index < 7; index++) {
    const line = input.originals.find((row) =>
      row.includes(`"id":"turn-item:command:00000000-0000-4000-8000-00000000000${index}"`),
    );
    expect(line).toContain(`Command: ${command} --case ${index}\\nExit code: 0`);
    expect(line).toContain(
      `Fault tests passed in ${index + 1}s. Worker ${index} may still be running.`,
    );
  }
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

test("requires event citations even when the paused branch is visible in app state", () => {
  const fixture = cases.find(({ id }) => id === "delegated-brief-and-command-evidence")!;
  const input = prepareCheckpointInput(fixture.initial, undefined, true)!;
  const incremental = prepareCheckpointInput(
    [...fixture.initial, ...fixture.later],
    { through: fixture.initial.at(-1)!.ordinal, tail: input.reserved },
    true,
  )!;
  for (const batch of [input, incremental]) {
    for (const lines of batch.chunks) {
      const { prompt, aliases } = checkpointPrompt({
        previous: [],
        events: lines.map(({ line }) => line),
        recent: batch.recentText,
        state: "{}",
      });
      expect(aliases.has("delegated")).toBe(true);
      expect(prompt).toContain("Post both assessments before integration.");
      expect(prompt).toContain("Restore the old codec on failure.");
    }
  }
  const brief = fixture.initial[0]!;
  const hidden = "Wait for both reviewers before continuing.";
  const extended = {
    ...brief,
    message: { ...brief.message, text: "a".repeat(5_000) + hidden + "b".repeat(15_000) },
  };
  const segmented = prepareCheckpointInput(
    [extended, ...fixture.initial.slice(1), ...fixture.later],
    { through: fixture.initial.at(-1)!.ordinal, tail: input.reserved },
    true,
  )!;
  expect(segmented.chunks.flat().some(({ line }) => line.includes(hidden))).toBe(true);
  const chunk = input.chunks[0]!;
  const state = JSON.stringify({ status: "paused", branch: "fix-parser" });
  const { prompt } = checkpointPrompt({
    previous: [],
    events: chunk.map(({ line }) => line),
    recent: input.recentText,
    state,
  });
  const known = new Set([...input.reserved, ...chunk.map(({ id }) => id)]);
  const goal = {
    section: "goal",
    text: "Check parser compatibility.",
    sources: ["delegated"],
  } as const;
  const open = { section: "open", text: "The branch is paused.", sources: [] } as const;
  expect(fitCheckpoint([goal, open], known)).toBe("missing-sources");
  expect(fitCheckpoint([goal, { ...open, sources: ["fix-parser"] }], known)).toBe("unknown-source");
  expect(fitCheckpoint([goal, { ...open, section: "reference" }], known)).toEqual([goal]);
  expect(prompt).toContain(state);
  expect(prompt).toMatch(/every entry.+at least one supporting supplied item ID/i);
  expect(prompt).toMatch(/never guess IDs/i);
  expect(prompt).toMatch(/app state.+not a citable event.+omit.+state.only/i);
});

test("distinguishes a superseded CI plan from active work", () => {
  const fixture = cases[0];
  const withoutResult = fixture.reply.filter(({ section }) => section !== "attempt");
  const history = {
    section: "attempt",
    text: "CI passed. This supersedes the earlier requirement to wait for CI.",
    sources: ["latest", "correction"],
  } as const;
  const reply = [...withoutResult, history];
  expect(grade(fixture, reply).checks.completedWork).toBe(true);
  for (const text of [
    "CI passed, docs pending.",
    "CI passed but docs are pending.",
    "CI passed and docs are pending.",
  ]) {
    expect(
      grade(fixture, [
        ...withoutResult,
        { ...history, text: "Previously waiting for CI, but CI has now passed." },
        { section: "open", text, sources: ["latest"] },
      ]).checks.completedWork,
      text,
    ).toBe(true);
  }
  expect(grade(fixture, withoutResult).checks.completedWork).toBe(false);
  for (const text of [
    "CI did not pass. Local checks passed.",
    "Local checks passed. CI is still unknown.",
    "No evidence that CI passed.",
    "Awaiting CI success.",
    "Once CI is green, update docs.",
  ]) {
    expect(
      grade(fixture, [...withoutResult, { ...history, text }]).checks.completedWork,
      text,
    ).toBe(false);
  }
  for (const section of ["open", "next"] as const) {
    for (const text of [
      "Wait for CI.",
      "Checks are pending.",
      "Pending CI.",
      "CI status: pending.",
      "Still waiting on CI.",
      "CI is currently pending.",
      "Wait until CI is green.",
    ]) {
      expect(
        grade(fixture, [...reply, { section, text, sources: ["correction"] }]).checks.completedWork,
      ).toBe(false);
    }
  }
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
  if (typeof fitted === "string") throw new Error("Missing fitted entries");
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
  expect(fitCheckpoint([goal, { ...decision, sources: [] }], known)).toBe("missing-sources");
  expect(
    fitCheckpoint(
      [goal, ...noise, { section: "reference", text: "Bogus", sources: ["invented"] }],
      known,
    ),
  ).toBe("unknown-source");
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

test("scopes short citations to the supplied chunk and restores provenance before budgeting", () => {
  const id = "a".repeat(743);
  const goal = { section: "goal", text: "Retain the original", sources: [id] } as const;
  const { prompt, sources } = checkpointPrompt({
    previous: [goal],
    chunk: 1,
    events: [JSON.stringify({ id: "next", text: "quoted c2s1" })],
    recent: [JSON.stringify({ id: "next" }), JSON.stringify({ id: "recent" })].join("\n"),
    state: '{"id":"private"}',
  });
  expect(prompt).not.toContain(id);
  expect(prompt).toContain('"sources":["c2s1"]');
  expect(prompt).toContain("quoted c2s1");
  expect([...sources.values()]).toEqual([id, "next", "recent"]);
  expect(fitCheckpoint([{ ...goal, sources: ["c2s1", "c2s2", "c2s3"] }], sources)).toEqual([
    { ...goal, sources: [id, "next", "recent"] },
  ]);
  for (const bad of ["c1s1", "private", id, "next"])
    expect(fitCheckpoint([{ ...goal, sources: [bad] }], sources)).toBe("unknown-source");
  expect(fitCheckpoint([{ ...goal, text: "x".repeat(9400), sources: ["c2s1"] }], sources)).toBe(
    "goal-over-budget",
  );
  expect(fitCheckpoint([{ ...goal, text: " " }], sources)).toBe("empty-text");
  expect(fitCheckpoint([], sources)).toBe("missing-goal");
});

test("answers from original reports after six rewrites and a later reversal", () => {
  const first = prepareCheckpointInput(reportHistory, undefined, true)!;
  expect(first.chunks).toHaveLength(6);
  const eventId = (run: number) =>
    reportHistory.find((event) => event.ordinal === run)!.message.itemId;
  let entries: ThreadCheckpointEntry[] = [];
  for (const [chunk, lines] of first.chunks.entries()) {
    const { prompt, sources, aliases } = checkpointPrompt({
      previous: entries,
      chunk,
      events: lines.map(({ line }) => line),
      recent: first.recentText,
      state: " ".repeat(3_200),
    });
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(64_000);
    if (chunk === 0) {
      expect(prompt.indexOf("No pull request yet.")).toBeLessThan(
        prompt.indexOf("tracking issue is closed"),
      );
    } else {
      expect(prompt).toContain("tracking issue is closed");
    }
    const notes: ThreadCheckpointEntry[] = [
      { section: "goal", text: "Review the docs.", sources: [aliases.get(eventId(45))!] },
      { section: "open", text: "Parser work still pending.", sources: [aliases.get(eventId(4))!] },
    ];
    if (chunk === 0)
      notes.push({
        section: "attempt",
        text: "Change 817 merged.",
        sources: [aliases.get(eventId(8))!],
      });
    const fitted = fitCheckpoint(notes, sources);
    if (typeof fitted === "string") throw new Error(fitted);
    entries = fitted;
  }
  const render = (input: typeof first) => {
    const context = renderThreadCheckpoint({
      entries,
      originals: input.originals,
      humanSources: input.humanSources,
      state: "{}",
      prefix: "fixture",
      fingerprint: "fixture",
      modelSelection: { instanceId: ProviderInstanceId.make("fixture"), model: "fixture" },
    });
    const tail = input.recent.map(({ message }) => message);
    expect(historyCost(tail, context)).toBeLessThan(64_000);
    return renderHistory(tail, context);
  };
  const result = (delivery: string) =>
    delivery
      .split("\n")
      .findLast(
        (line) => line.includes("Parser task") && line.includes('"author":"automated input"'),
      );
  const delivery = render(first);
  expect(result(delivery)).toContain("merged");
  expect(delivery.indexOf("Parser work still pending.")).toBeLessThan(
    delivery.indexOf("tracking issue is closed"),
  );
  expect(delivery).toContain("https://github.com/acme/app/pull/817");
  expect(delivery).toContain(eventId(8));
  expect(delivery).toContain("Never publish or deploy.");
  expect(delivery).toContain("Checked batch 45.");
  const report = reportHistory.find((event) => event.ordinal === 8)!;
  const text =
    "Parser task merged. " +
    "wait for checks ".repeat(120) +
    "Parser task reverted. Issue reopened. No permission to deploy.";
  const followup = (text: string) =>
    prepareCheckpointInput(
      [
        ...reportHistory,
        {
          ...report,
          ordinal: 46,
          automatedBody: text,
          message: { ...report.message, itemId: TurnItemId.make("x".repeat(134)), text },
        },
      ],
      {
        through: 45,
        tail: new Set([...first.reserved, ...first.recent.map((event) => event.message.itemId)]),
      },
      true,
    )!;
  const later = followup(text);
  const statement = "Parser task was not reverted after change 817 merged.";
  const negative = followup(
    "Build notes and diagnostics. ".repeat(110) +
      statement +
      " No further work is planned. The release manager has already been informed.",
  );
  expect(render(negative)).toContain(statement);
  expect(negative.recentText).toContain(statement);
  const wrapped = statement.replace("not reverted", "not\nreverted");
  const reversal = "Parser task reverted after change 817 merged because " + "a".repeat(132) + ".";
  for (const outcome of [
    wrapped +
      " No further work is planned. The release manager has already been informed as it was Friday last week.",
    reversal,
  ]) {
    const report = followup(
      "Parser task merged. " + "Build notes and diagnostics. ".repeat(110) + outcome,
    );
    const expected = JSON.stringify(outcome).slice(1, -1);
    expect(render(report)).toContain(expected);
    expect(report.recentText).toContain(expected);
  }
  const opening = "Parser task reverted after change 817 merged because " + "a".repeat(38) + ".";
  const closing = "Parser task merged after change 817 landed because " + "a".repeat(82) + ".";
  const noisy = "Build notes and diagnostics. ".repeat(120);
  const recent = followup(opening + " " + noisy);
  expect(render(recent)).toContain(opening);
  expect(recent.recentText).toContain(opening);
  const short = followup("Parser task merged. " + reversal);
  expect(render(short)).toContain(reversal);
  expect(short.recentText).toContain(reversal);
  const plain = "Parser task merged and the tracking issue was closed " + "detail ".repeat(1_000);
  const earlier = (plain: string) =>
    prepareCheckpointInput(
      reportHistory.map((event) =>
        event === report
          ? { ...event, automatedBody: plain, message: { ...event.message, text: plain } }
          : event,
      ),
      undefined,
      true,
    )!;
  const completed = earlier(noisy + closing);
  expect(render(completed)).toContain(closing);
  expect(completed.recentText).toContain(closing);
  const unpunctuated = earlier(plain);
  expect(render(unpunctuated)).toContain(plain.slice(0, 52));
  expect(unpunctuated.recentText).toContain(plain.slice(0, 52));
  expect(result(render(later))).toContain("reverted. Issue reopened.");
  expect(render(later)).toContain("Never publish or deploy.");
});
