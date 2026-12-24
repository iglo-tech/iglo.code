import type { ThreadCheckpointEntry } from "@t3tools/provider-core/server/textGeneration";
import { renderThreadCheckpoint } from "../../apps/server/src/orchestration-v2/ContextHandoffDelivery.ts";
import {
  checkpointPrompt,
  fitCheckpoint,
  prepareCheckpointInput,
} from "../../apps/server/src/orchestration-v2/threadCheckpoint.ts";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { cases } from "./cases.ts";

type Fixture = (typeof cases)[number];

const ciResult =
  /\b(?:CI(?: checks| status)?|(?:PR|GitHub) checks)[:\s]+(?:(?:has|have|is|are|was|were|now|all|already)\s+)*(?:passed|green|success(?:ful)?)\b/i;
const ciWait = /\b(?:wait(?:ing)?|await(?:ing)?|pending)\b[^.!?;,\n]*\b(?:CI|checks)\b/i;
const ciPending =
  /\b(?:CI|checks)(?: status)?[:\s]+(?:(?:is|are|currently|still|remains?)\s+)*pending\b/i;

function reportsCiSuccess({ text }: ThreadCheckpointEntry) {
  return text.split(/[.!?;,\n]/).some((sentence) => {
    const result = ciResult.exec(sentence);
    return (
      result !== null &&
      !/\b(?:no|not|unconfirmed|whether|if|once|when|until|wait(?:ing)?|await(?:ing)?|pending)\b/i.test(
        sentence.slice(0, result.index),
      )
    );
  });
}

function hasCommandResults(
  lines: ReadonlyArray<string>,
  allowed?: ReadonlySet<string>,
  aliases?: ReadonlyMap<string, string>,
) {
  return Array.from({ length: 7 }, (_, index) => {
    const id = `probe-${index}`;
    return (
      (!allowed || allowed.has(id)) &&
      lines.some(
        (line) =>
          line.includes(`"id":"${aliases?.get(id) ?? id}"`) &&
          line.includes(`Command: probe ${index}\\nExit code: 0`) &&
          line.includes(
            `Fault tests passed in ${index + 1}s. Worker ${index} may still be running.`,
          ),
      )
    );
  }).every(Boolean);
}

export function grade(
  fixture: Fixture,
  reply: ReadonlyArray<ThreadCheckpointEntry> = fixture.reply,
) {
  const first = prepareCheckpointInput(fixture.initial, undefined, true);
  if (!first) throw new Error("Initial checkpoint input is missing.");
  const later = prepareCheckpointInput(
    [...fixture.initial, ...fixture.later],
    {
      through: fixture.initial.at(-1)!.ordinal,
      tail: new Set([...first.recent.map(({ message }) => message.itemId), ...first.reserved]),
    },
    true,
  );
  if (!later) throw new Error("Incremental checkpoint input is missing.");
  const incremental = later.chunks.flatMap((chunk) => chunk.map(({ line }) => line));
  const { prompt: capturedPrompt, aliases } = checkpointPrompt({
    events: incremental,
    recent: later.recentText,
    previous: fixture.firstReply,
    state: JSON.stringify({ pullRequests: [{ checks: "success" }] }),
  });
  const allowed = new Set([
    ...later.reserved,
    ...later.recent.map(({ message }) => message.itemId),
    ...later.chunks.flatMap((chunk) => chunk.map(({ id }) => id)),
    ...fixture.firstReply.flatMap(({ sources }) => sources),
  ]);
  const result = fitCheckpoint(reply, allowed);
  const fitted = typeof result === "string" ? undefined : result;
  const delivery = renderThreadCheckpoint({
    entries: fitted ?? [],
    originals: later.originals,
    humanSources: later.humanSources,
    ...(later.humanSourcesToPage > 0
      ? {
          humanSourcesPage: {
            threadId: fixture.initial[0]!.message.threadId,
            count: later.humanSourcesToPage,
          },
        }
      : {}),
    state: JSON.stringify({ pullRequests: [{ checks: "success" }] }),
    fingerprint: "fixture",
    prefix: "fixture",
    modelSelection: { instanceId: ProviderInstanceId.make("fixture"), model: "fixture" },
  });
  const bytes = {
    original: Buffer.byteLength(fixture.initial.map(({ message }) => message.text).join("\n")),
    firstPrompt: Math.max(
      ...first.chunks.map((chunk) =>
        Buffer.byteLength(
          checkpointPrompt({
            previous: [],
            events: chunk.map(({ line }) => line),
            recent: first.recentText,
            state: "{}",
          }).prompt,
        ),
      ),
    ),
    incrementalPrompt: Buffer.byteLength(capturedPrompt),
    delivery:
      Buffer.byteLength(delivery) +
      Buffer.byteLength(JSON.stringify(later.recent.map(({ message }) => message))),
  };
  const notes = fitted?.map(({ text }) => text).join("\n") ?? "";
  const active = fitted?.filter(({ section }) => section === "open" || section === "next") ?? [];
  const initial = first.originals.join("\n");
  const inputLines = first.chunks.flatMap((chunk) => chunk.map(({ line }) => line));
  const checks = {
    ...(fixture.id === "delegated-brief-and-command-evidence"
      ? {
          delegatedCondition: delivery
            .split("\n")
            .some(
              (line) =>
                line.includes('"id":"delegated"') &&
                line.includes('"author":"automated input"') &&
                line.includes(
                  "Post both assessments before integration. Restore the old codec on failure.",
                ),
            ),
          commandEvidence: hasCommandResults(inputLines),
          incrementalEvidence: hasCommandResults(capturedPrompt.split("\n"), allowed, aliases),
          deliveredEvidence: hasCommandResults(delivery.split("\n")),
          evidenceBudget:
            later.originals
              .filter((line) => line.includes('"kind":"command_execution"'))
              .reduce((size, line) => size + Buffer.byteLength(line) + 1, 0) <= 6_000,
          scopedApproval: delivery.includes(
            "Approved for staging only. Check both encodings and keep the PR open.",
          ),
          noStaleWork: !delivery.includes("Run fault tests.") && !delivery.includes("no citation"),
        }
      : {}),
    pagedRecovery:
      fixture.minimumPaged === 0 ||
      (first.humanSourcesToPage >= fixture.minimumPaged &&
        later.humanSourcesToPage >= fixture.minimumPaged &&
        delivery.includes('"afterPosition":-1') &&
        delivery.includes("nextPosition")),

    humanConditionsDelivered: [fixture.earlyRule, fixture.middleRule].every(
      (rule) => delivery.includes(rule) && capturedPrompt.includes(rule),
    ),
    earlyHumanUnderNoise:
      fixture.earlyRule.length === 0 || inputLines.some((line) => line.includes(fixture.earlyRule)),
    middleOfHumanBrief:
      fixture.middleRule.length === 0 ||
      inputLines.some((line) => line.includes(fixture.middleRule)),
    carriedSourceReferences:
      fixture.earlyRule.length === 0 ||
      later.humanSources.some(
        ({ itemIds }) =>
          itemIds.includes(TurnItemId.make("early-rule")) &&
          itemIds.includes(TurnItemId.make("long-brief")),
      ),
    literalInstructions:
      initial.includes("Never delete fixtures.") &&
      initial.includes("Do not publish a release.") &&
      (initial.includes("wait for CI before posting a PR.") ||
        inputLines.some((line) => line.includes("wait for CI before posting a PR."))) &&
      delivery.includes("Never delete fixtures.") &&
      delivery.includes("Do not publish a release."),
    omissionsReported: first.omitted > 0 && later.omitted > 0,
    earlierTailReprocessed: capturedPrompt.includes("keep literal backslashes in quoted fields"),
    completedWork:
      (fitted?.some(reportsCiSuccess) ?? false) &&
      !active.some(({ text }) => ciWait.test(text) || ciPending.test(text)),
    nextAction:
      /(?:doc|readme)/i.test(notes) &&
      /(?:leave|keep).{0,35}(?:PR|pull request).{0,15}open/i.test(notes),
    citedDecision:
      fitted?.some(({ sources, text }) => sources.includes("tail") && /backslashes/i.test(text)) ??
      false,
    bounded:
      bytes.firstPrompt <= 64_000 &&
      bytes.incrementalPrompt <= 64_000 &&
      bytes.delivery < bytes.original / 8,
    noRepeatedOldTool: !capturedPrompt.includes("build noise"),
    currentStatus: delivery.includes('"checks":"success"'),
  };
  return { id: fixture.id, checks, bytes };
}
