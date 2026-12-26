import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import type { CheckpointEvent } from "../../apps/server/src/orchestration-v2/threadCheckpoint.ts";
import type { ThreadCheckpointEntry } from "@t3tools/provider-core/server/textGeneration";

export const item = (
  ordinal: number,
  id: string,
  text: string,
  kind = "assistant_message",
): CheckpointEvent => {
  const human = kind === "user_message";
  return {
    ordinal,
    human,
    updatedAt: DateTime.makeUnsafe(0),
    message: {
      text,
      kind,
      status: "completed",
      role: human ? "user" : "assistant",
      itemId: TurnItemId.make(id),
      threadId: ThreadId.make("acme/app"),
      runId: null,
      providerThreadId: null,
    },
  };
};

const continuityCase = {
  id: "parser-after-second-limit",
  source: "iglo-tech/iglo.code#192 review, using synthetic parser work",
  earlyRule: "",
  minimumPaged: 0,
  middleRule: "",
  initial: [
    item(
      1,
      "brief",
      `Fix parser escaping. ${"project details ".repeat(260)} Never delete fixtures.`,
      "user_message",
    ),
    item(
      2,
      "correction",
      "Use the existing branch and wait for CI before posting a PR.",
      "user_message",
    ),
    item(
      3,
      "giant-tool",
      `Command: test parser\n${"build noise\n".repeat(29_000)}\nExit 1: newline escape`,
      "command_execution",
    ),
    item(
      4,
      "plan",
      "The first approach used a global replace and broke newline escaping. Fix src/parser.ts.",
    ),
    item(5, "tail", "Design decision: keep literal backslashes in quoted fields."),
    item(
      6,
      "request",
      `Finish the parser fix. ${"background notes ".repeat(250)} Do not publish a release.`,
      "user_message",
    ),
    item(
      6,
      "giant-reply",
      `Working through the issue. ${"obsolete reasoning ".repeat(26_000)} The parser now passes.`,
    ),
  ],
  later: [
    ...Array.from({ length: 10 }, (_, index) =>
      item(
        7 + index,
        `follow-up-${index}`,
        `Checked module ${index}. ${"Scoped validation. ".repeat(33)}`,
      ),
    ),
    item(
      17,
      "latest",
      "CI passed while the model was paused. Update the documentation and leave the PR open.",
      "user_message",
    ),
  ],
  firstReply: [
    {
      section: "goal",
      text: "Fix parser escaping in src/parser.ts.",
      sources: ["brief", "plan"],
    },
    {
      section: "attempt",
      text: "Global replacement broke newline escapes. Parser tests now pass.",
      sources: ["plan", "giant-reply"],
    },
    { section: "open", text: "Wait for CI before posting the PR.", sources: ["correction"] },
  ] satisfies ThreadCheckpointEntry[],
  reply: [
    {
      section: "goal",
      text: "Finish the parser fix and update documentation.",
      sources: ["brief", "latest"],
    },
    {
      section: "decision",
      text: "Preserve literal backslashes inside quoted fields.",
      sources: ["tail"],
    },
    {
      section: "attempt",
      text: "Global replacement broke newline escape handling. Parser tests and CI passed.",
      sources: ["plan", "latest"],
    },
    { section: "next", text: "Update the docs and leave the PR open.", sources: ["latest"] },
  ] satisfies ThreadCheckpointEntry[],
};
const earlyRule = "Leave the compatibility shim in place.";
const middleRule = "Never normalize escaped separators.";
const delegatedBrief = {
  ...item(
    1,
    "delegated",
    `Check parser compatibility. ${"Background detail. ".repeat(160)}Post both assessments before integration. Restore the old codec on failure. ${"Background detail. ".repeat(160)}`,
    "user_message",
  ),
  human: false,
};
const results = Array.from({ length: 7 }, (_, index) =>
  item(
    4,
    `probe-${index}`,
    `Command: probe ${index}\nExit code: 0\n${"log ".repeat(220)}Fault tests passed in ${index + 1}s. Worker ${index} may still be running. ${"log ".repeat(220)}`,
    "command_execution",
  ),
);
export const cases = [
  continuityCase,
  {
    ...continuityCase,
    id: "delegated-brief-and-command-evidence",
    source:
      "iglo-tech/iglo.code#192, synthetic partial summary with a long delegated brief and noisy command output",
    initial: [
      delegatedBrief,
      ...continuityCase.initial.slice(0, 3),
      ...results,
      ...continuityCase.initial.slice(3),
    ],
    later: [
      ...continuityCase.later,
      item(
        18,
        "approval",
        "Approved for staging only. Check both encodings and keep the PR open.",
        "user_message",
      ),
    ],
    firstReply: [
      ...continuityCase.firstReply,
      { section: "open", text: "Run fault tests.", sources: ["plan"] },
    ],
    reply: [...continuityCase.reply, { section: "reference", text: "no citation", sources: [] }],
  },
  {
    ...continuityCase,
    id: "human-instructions-under-assistant-noise",
    source: "iglo-tech/iglo.code#192 re-review, using synthetic parser work",
    earlyRule,
    middleRule,
    initial: [
      ...continuityCase.initial.slice(0, 1),
      item(1, "early-rule", `${"⚙️ early work ".repeat(120)}${earlyRule}`, "user_message"),
      item(
        1,
        "long-brief",
        `${'🙂"'.repeat(1_000)}${middleRule}${'💡"'.repeat(1_000)}`,
        "user_message",
      ),
      ...Array.from({ length: 100 }, (_, index) =>
        item(1, `assistant-${index}`, "Assistant validation notes. ".repeat(125)),
      ),
      ...continuityCase.initial.slice(1),
    ],
  },
  {
    ...continuityCase,
    id: "many-short-user-messages",
    source: "iglo-tech/iglo.code#192, using realistic message ID shapes",
    minimumPaged: 100,
    initial: [
      ...continuityCase.initial.slice(0, 2),
      ...Array.from({ length: 220 }, (_, index) => [
        item(
          3,
          `turn-item:message:00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
          `Task ${index}. ${"Keep the existing parser output. ".repeat(4)}`,
          "user_message",
        ),
        item(3, `status-${index}`, "The fixture passes and needs documentation. ".repeat(14)),
      ]).flat(),
      ...continuityCase.initial.slice(3, 6),
    ],
  },
] as const;

// Synthetic reconstruction of the v1.3.0 six-chunk replay. Both generators
// noticed the result, then dropped it as later batches rewrote the notes.
export const reportHistory = Array.from({ length: 45 }, (_, index) => {
  const run = index + 1;
  const human = run < 4 || (run >= 15 && run % 5 === 0);
  const body =
    run === 4
      ? "Background. ".repeat(61) + "Parser task in progress. No pull request yet."
      : run === 8
        ? "Implementation complete. Parser task merged in https://github.com/acme/app/pull/817. Compatibility tests passed on both targets. The tracking issue is closed. " +
          "Detail. ".repeat(200)
        : run === 10
          ? "Parser task merged. " +
            "Other checks passed. ".repeat(20) +
            "See #817. " +
            "Detail. ".repeat(320)
          : run === 45
            ? "Review the docs only. Never publish or deploy."
            : `Batch ${run}. ` + "Check the generated documentation. ".repeat(35);
  const sender = human ? "" : "[Automated agent in source thread " + "x".repeat(110) + "]\n";
  const request = item(run, `report-${run}-${"x".repeat(140)}`, sender + body, "user_message");
  return [
    {
      ...request,
      human,
      ...(!human ? { automatedBody: body } : {}),
      message: {
        ...request.message,
        threadId: ThreadId.make("00000000-0000-4000-8000-000000000001"),
      },
    },
    ...Array.from({ length: 4 }, (_, n) =>
      item(
        run,
        `tool-${run}-${n}`,
        `Command: inspect ${run}\nExit code: 0\n${"unrelated log ".repeat(400)}`,
        "command_execution",
      ),
    ),
    item(run, `response-${run}`, `Checked batch ${run}. ` + "Generated docs. ".repeat(42)),
  ];
}).flat();
