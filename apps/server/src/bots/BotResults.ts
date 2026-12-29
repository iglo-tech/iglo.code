import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotCardRecord, BotTarget, ThreadsResult } from "@t3tools/contracts/bots";
import {
  idleCompactionOf,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { scriptPunctuationAfterAscii } from "@t3tools/shared/markdownLinks";
import { parseMarkdownWithMath } from "@t3tools/shared/markdownMath";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { looksLikeInterimNarration } from "@t3tools/shared/orchestrationV2Timeline";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { LocalJobRunner } from "../localJobs/LocalJobRunner.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import {
  isBackgroundWakeRunForShell,
  isQuietRunForShell,
  ProjectionStoreV2,
} from "../orchestration-v2/ProjectionStore.ts";
import { continuationSource } from "../orchestration-v2/usageLimitRecovery.ts";
import { forkParked } from "../serverActivation.ts";
import { isAutomaticReplyCard, isIndependentTopic } from "./botTopic.ts";
import { WorkerdBotsClient } from "./WorkerdBotsClient.ts";

const ACKNOWLEDGEMENT =
  /^(?:ok(?:ay)?|got it|understood|noted|will do|thanks|thank you|okej|dzięki|dziękuję|jasne|rozumiem|dobrze|przyjąłem|przyjęłam|przyjęte|zanotowane|zrozumiałem|zrozumiałam|w porządku|👍)$/iu;
const PROGRESS = [
  /^(?:i(?:['’]ll| will) )?report back(?:\s|$)/iu,
  /^(?:wrócę z wynik(?:iem|ami)|odezwę się|sprawdzam|sprawdzę|zerknę|przejrzę|testuję|uruchamiam|czekam|dam znać|biorę się za)(?:\s|$)/iu,
  /^(?:je (?:vérifie|regarde|lance|teste|reviens|vous tiens au courant|(?:vais|suis en train de) (?:vérifier|regarder|lancer|tester))|j['’]attends|(?:le calcul|les tests|la vérification) (?:est|sont) en cours)(?:\s|$)/iu,
];

function isProgressClause(part: string) {
  const clause = part
    .trim()
    .replace(/^(?:and |et )?(?:then|next|teraz|potem|następnie|najpierw|puis|ensuite)\s+/iu, "");
  return (
    !clause ||
    ACKNOWLEDGEMENT.test(clause) ||
    looksLikeInterimNarration(clause) ||
    PROGRESS.some((pattern) => pattern.test(clause))
  );
}

const QUESTION_MARK = /[?？؟﹖⁇⁈⁉]/u;

// Keep link labels but ignore destinations, bare URLs and code when reading the prose.
function parseReplyProse(text: string) {
  let tree;
  try {
    tree = parseMarkdownWithMath(text);
  } catch {
    // Deeply nested Markdown can exceed the parser's stack. Keep the original reply.
    return undefined;
  }
  let hasHeading = false;
  let hasOrderedMultiStepList = false;
  const parts: string[] = [];
  const visit = (node: (typeof tree.children)[number]) => {
    if (node.type === "heading") hasHeading = true;
    if (node.type === "list" && node.ordered === true && node.children.length > 1)
      hasOrderedMultiStepList = true;
    if (node.type === "text") parts.push(node.value);
    if (node.type === "link" && node.children.length === 1) {
      const label = node.children[0];
      if (
        label?.type === "text" &&
        (label.value === node.url || "http://" + label.value === node.url)
      ) {
        const end = scriptPunctuationAfterAscii(label.value);
        if (end > 0) parts.push(label.value.slice(end));
        return;
      }
    }
    if ("children" in node) {
      for (const child of node.children) visit(child);
    }
    if (node.type === "paragraph" || node.type === "heading" || node.type === "break")
      parts.push("\n");
  };
  for (const child of tree.children) visit(child);
  return {
    prose: parts.join("").trim(),
    isWrittenPlan: hasHeading && hasOrderedMultiStepList,
  };
}

function hasQuestion(text: string) {
  const parsed = parseReplyProse(text);
  return QUESTION_MARK.test(parsed ? parsed.prose : text);
}

function classifyReply(text: string): "interim" | "question" | "plan" | "result" {
  const parsed = parseReplyProse(text);
  if (!parsed) return QUESTION_MARK.test(text) ? "question" : "result";
  const { prose, isWrittenPlan } = parsed;
  if (QUESTION_MARK.test(prose)) return "question";
  if (isWrittenPlan) return "plan";
  // A Polish indirect question ("sprawdzę, czy …") belongs to the preceding verb.
  const clauses = prose
    .replace(/,(?=\s+czy\s)/giu, "")
    .split(/[\n,;:…]|[.!](?=\s|$)|\s(?:but|ale|mais|—)\s/iu);
  return prose && clauses.every(isProgressClause) ? "interim" : "result";
}

function finalReply(run: OrchestrationV2Run, items: ReadonlyArray<OrchestrationV2TurnItem>) {
  let plan = "";
  let message:
    | {
        text: string;
        checkWorkAt: DateTime.Utc | undefined;
        bypassProgressWake: boolean;
      }
    | undefined;
  for (const item of items) {
    if (item.parentItemId || item.providerThreadId !== run.providerThreadId) continue;
    if (item.type === "proposed_plan" && !item.streaming && item.markdown.trim()) {
      plan = item.markdown.trim();
      message = undefined;
    }
    if (
      item.type !== "assistant_message" ||
      item.streaming ||
      item.delivery ||
      (item.phase && item.phase !== "final_answer")
    )
      continue;
    const text = item.text.trim();
    if (!text) continue;
    const kind = classifyReply(text);
    if (kind === "interim") continue;
    message = {
      text,
      checkWorkAt:
        kind === "question" || kind === "plan" ? undefined : (item.completedAt ?? item.updatedAt),
      bypassProgressWake: kind === "question",
    };
  }
  let body = message?.text ?? "";
  if (plan && !body.includes(plan)) body = plan.includes(body) ? plan : plan + "\n\n" + body;
  // A plan or a question is actionable even while the worker waits on another job.
  return {
    body,
    checkWorkAt: plan ? undefined : message?.checkWorkAt,
    bypassProgressWake: Boolean(plan) || Boolean(message?.bypassProgressWake),
  };
}

function isPeerAgentMcpSend(
  origin: OrchestrationV2Run,
  messages: readonly OrchestrationV2ConversationMessage[],
) {
  return (
    origin.ordinal > 1 &&
    messages.length > 0 &&
    messages.every(
      (message) =>
        message.createdBy === "agent" &&
        message.creationSource === "mcp" &&
        message.context?.botReplyTo === undefined &&
        message.scheduledTaskId === undefined &&
        message.delegatedCompletion === undefined &&
        message.notification === undefined,
    )
  );
}

interface ResultSource {
  readonly origin: OrchestrationV2Run;
  readonly reply: OrchestrationV2ConversationMessage | undefined;
  readonly parents: readonly RunId[];
}

// A wake can finish several requests. Follow only earlier runs in this thread. A steer
// carrying a fresh dashboard request breaks the chain, even on a reused provider turn.
const resultSources = Effect.fnUntraced(function* (
  store: ProjectionStoreV2["Service"],
  run: OrchestrationV2Run,
  inputs: readonly OrchestrationV2ConversationMessage[],
) {
  const sources: ResultSource[] = [];
  let wave = [{ origin: run, messages: inputs }];
  const seen = new Set([run.id]);
  while (wave.length) {
    const runIds: RunId[] = [];
    for (const { origin, messages } of wave) {
      const reply = messages.findLast(({ context }) => context?.botReplyTo);
      if (reply) {
        sources.push({ origin, reply, parents: [] });
        continue;
      }
      if (messages.some((message) => idleCompactionOf(message))) continue;
      const resumed = continuationSource(origin);
      const parents = resumed
        ? [resumed]
        : messages.flatMap(({ creationSource, delegatedCompletion, notification }) => {
            if (creationSource !== "server" && creationSource !== "provider") return [];
            if (delegatedCompletion) return [delegatedCompletion.parentRunId];
            return (
              notification?.sourceRunIds ??
              (notification?.sourceRunId ? [notification.sourceRunId] : [])
            );
          });
      if (!parents.length && isPeerAgentMcpSend(origin, messages)) continue;
      sources.push({ origin, reply, parents });
      for (const id of parents) {
        if (seen.has(id)) continue;
        seen.add(id);
        runIds.push(id);
      }
    }
    if (!runIds.length) break;
    const { runs, messages } = yield* store.getThreadRecords(run.threadId, ["runs", "messages"], {
      runIds,
      messageRunIds: runIds,
      messageRoles: ["user"],
    });
    const prompts = Map.groupBy(messages, (message) => message.runId);
    wave = runs
      .filter((parent) => !parent.delegatedTaskId && parent.ordinal < run.ordinal)
      .map((origin) => ({ origin, messages: prompts.get(origin.id) ?? [] }));
  }
  return sources.sort((a, b) => a.origin.ordinal - b.origin.ordinal);
});

function hasUnreportedSource(
  runId: RunId,
  botId: string,
  sources: readonly ResultSource[],
  topic: readonly BotCardRecord[],
  current: (typeof ThreadsResult.Type.threads)[number] | undefined,
  actionableBody: string | undefined,
) {
  const reports = current?.runReports;
  const versions = new Map(reports?.map((row) => [row.runId, row.version]));
  const explicit: BotCardRecord[] = [];
  const delivered = new Set<string>();
  for (const card of topic) {
    if (!card.dedupeKey?.startsWith("result:")) explicit.push(card);
    else if (card.body === actionableBody) delivered.add(card.dedupeKey);
  }
  const requestVersion = ({ origin, reply }: ResultSource) => {
    const replyTo = reply?.context?.botReplyTo;
    if (!replyTo) {
      // Only a legacy or untagged closure applies to the whole topic. Tagged reports
      // are checked against each run in the request chain below.
      if (
        current?.status === "closed" &&
        (!reports || (versions.get(null) ?? 0) === current.lastReportVersion)
      )
        return;
      if (reports ? !versions.has(null) : current?.runReportVersion === 0) return 0;
      // Older senders have no run identity. Moving an old card to Later is not a new report.
      const started = DateTime.toEpochMillis(origin.startedAt ?? origin.requestedAt);
      if (current?.untaggedReportAt != null)
        return current.untaggedReportAt >= started ? undefined : 0;
      return explicit.some((card) => card.updatedAt >= started) ? undefined : 0;
    }
    if (replyTo.intakeBotId) {
      if (replyTo.intakeBotId !== botId || replyTo.cardIds.length) return;
    } else {
      const cards = topic.filter((card) => replyTo.cardIds.includes(card.id));
      if (
        !cards.length ||
        cards.length !== replyTo.cardIds.length ||
        cards.some((card) => card.status === "dismissed")
      )
        return;
    }
    const reported = reports
      ? (versions.get(null) ?? 0)
      : (current?.runReportVersion ?? current?.lastReportVersion);
    if (reported !== undefined)
      return reported <= replyTo.fleetVersion ? replyTo.fleetVersion : undefined;
    const replyAt = DateTime.toEpochMillis(reply.createdAt);
    if (current?.status === "closed" && replyAt <= current.updatedAt) return;
    if (explicit.some((card) => !replyTo.cardIds.includes(card.id) && card.createdAt >= replyAt))
      return;
    return replyTo.fleetVersion;
  };
  // Process each run once, oldest first. A report covers only the branches that pass
  // through it. A batch still needs an answer if any branch has an unreported request.
  const pending = new Map<RunId, { run: OrchestrationV2Run; version: number }>();
  for (const source of sources) {
    const { origin, parents } = source;
    if (delivered.has("result:" + origin.id)) continue;
    let version = parents.length ? undefined : requestVersion(source);
    for (const id of parents) {
      const parent = pending.get(id);
      if (!parent || parent.run.ordinal >= origin.ordinal) continue;
      if (
        continuationSource(origin) &&
        !["interrupted", "failed", "cancelled"].includes(parent.run.status)
      )
        continue;
      version = Math.max(version ?? 0, parent.version);
    }
    if (version !== undefined && (versions.get(origin.id) ?? 0) <= version)
      pending.set(origin.id, { run: origin, version });
  }
  return pending.has(runId);
}

export const make = Effect.fn("BotResults.make")(function* (
  environmentId: EnvironmentId,
  hasJobWake?: LocalJobRunner["Service"]["hasWakeForRun"],
) {
  const client = yield* WorkerdBotsClient;
  const store = yield* ProjectionStoreV2;
  return Effect.fn("BotResults.receive")(function* (event: OrchestrationV2DomainEvent) {
    const { threadId } = event;
    const target = { environmentId, threadId };
    const matches = (row: BotTarget) =>
      row.environmentId === environmentId && row.threadId === threadId;
    if (event.type === "thread.created") {
      const thread = event.payload;
      const botId = thread.bot?.botId;
      if (
        !botId ||
        !isIndependentTopic(thread) ||
        (!thread.launchedFrom && !thread.launchedByThreadId)
      )
        return;
      // Older Fleet workers ignore ensureOnly. Avoid overwriting a known summary on those too.
      if (!(yield* client.threads(botId, "all")).threads.some(matches))
        yield* client.register(botId, { ...target, title: thread.title, ensureOnly: true });
      return;
    }
    if (event.type !== "run.updated") return;
    const run = event.payload;
    // Checkpoint capture and subsequent metadata changes write the completed run again.
    if (
      run.status !== "completed" ||
      run.delegatedTaskId ||
      run.checkpointId ||
      !run.completedAt ||
      DateTime.toEpochMillis(run.completedAt) !== DateTime.toEpochMillis(event.occurredAt)
    )
      return;
    const thread = yield* store.findThread(threadId);
    if (
      !thread?.bot?.botId ||
      !isIndependentTopic(thread) ||
      thread.archivedAt ||
      thread.deletedAt ||
      thread.settledOverride === "settled"
    )
      return;
    const botId = thread.bot.botId;
    const shell = yield* store.getThreadShell(threadId);
    if (!shell) return;
    // Registration and earlier deliveries are serialized per thread. The shell can
    // already describe a different run when this completion reaches the listener.
    const latest = shell.latestRunId === run.id;
    if (latest) {
      if (shell.status !== "completed" || shell.pendingRuntimeRequest || shell.latestRunQuiet)
        return;
    } else if ((yield* store.getRun(threadId, run.id))?.status !== "completed") return;
    const { messages: inputs, turnItems } = yield* store.getThreadRecords(
      threadId,
      ["messages", "turnItems"],
      {
        messageRunIds: [run.id],
        messageRoles: ["user"],
        turnItemRunId: run.id,
        turnItemTypes: ["assistant_message", "proposed_plan"],
        turnItemStatuses: ["completed"],
      },
    );
    const { body, checkWorkAt, bypassProgressWake } = finalReply(run, turnItems);
    if (!body) return;
    if (
      !latest &&
      inputs.some((message) => message.id === run.userMessageId && message.scheduledTaskId)
    ) {
      const records = yield* store.getThreadRecords(threadId, ["messages", "turnItems"], {
        messageRunIds: [run.id],
        turnItemRunId: run.id,
        turnItemTypes: ["dynamic_tool"],
        turnItemStatuses: ["completed"],
      });
      if (isQuietRunForShell(run, records)) return;
    }
    if (
      !bypassProgressWake &&
      !inputs.some(({ context }) => context?.botReplyTo) &&
      isBackgroundWakeRunForShell(run, { messages: inputs })
    )
      return;
    if (checkWorkAt) {
      if (hasJobWake && (yield* hasJobWake(threadId, run.id, checkWorkAt))) return;
      const pending = shell.pendingBackgroundTasks ?? [];
      if (
        (latest &&
          shell.runningSubagentCount &&
          !pending.some((task) => task.kind === "subagent")) ||
        backgroundWorkHoldsCompletion(
          pending.filter((task) => (task.runId ? task.runId === run.id : latest)),
        )
      )
        return;
    }
    const sources = yield* resultSources(store, run, inputs);
    if (!sources.some(({ parents }) => !parents.length)) return;
    const { cards = [] } = yield* client.cards({ botId, ...target, status: "all" });
    const topic = cards.filter(matches);
    // Each terminal wake owns its own answer. Siblings share inputs, not results.
    const dedupeKey = "result:" + run.id;
    if (topic.some((card) => card.dedupeKey === dedupeKey)) return;
    const attempts = sources.map(({ origin }) => origin.id);
    const current = (yield* client.threads(botId, "all", attempts)).threads.find(matches);
    if (
      !hasUnreportedSource(run.id, botId, sources, topic, current, checkWorkAt ? undefined : body)
    )
      return;
    if ((yield* client.getBot(botId)).archived) return;
    const posted = yield* client.post({
      ...target,
      botId,
      title: thread.title,
      body,
      kind: "reply",
      automaticResult: true,
      selectionMode: "none",
      dedupeKey,
    });
    if (!posted.created) return;
    const answeringCardIds = new Set(
      sources.flatMap(({ reply }) => reply?.context?.botReplyTo?.cardIds ?? []),
    );
    const superseded = topic.filter(
      (card) =>
        card.botId === botId &&
        card.id !== posted.card.id &&
        !answeringCardIds.has(card.id) &&
        card.status === "open" &&
        isAutomaticReplyCard(card) &&
        !hasQuestion(card.body),
    );
    for (const card of superseded) {
      yield* client.setStatus({ cardId: card.id, status: "dismissed" }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not dismiss superseded automatic bot reply card", {
            threadId,
            cardId: card.id,
            error,
          }),
        ),
      );
    }
  });
});

export const start = Effect.fn("BotResults.start")(function* () {
  if (!(yield* WorkerdBotsClient).configured) return;
  const events = yield* EventSinkV2;
  const topics = yield* KeyedLock.makeRunner<ThreadId>();
  const receive = yield* make(
    yield* (yield* ServerEnvironment).getEnvironmentId,
    (yield* LocalJobRunner).hasWakeForRun,
  );
  const afterSequence = yield* events.latestSequence().pipe(Effect.orDie);
  yield* forkParked(
    events.stream({ afterSequence, reactor: "lifecycle" }).pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "thread.created" ||
          (event.type === "run.updated" && event.payload.status === "completed"),
      ),
      Stream.runForEach(({ event }) =>
        topics.run(
          event.threadId,
          receive(event).pipe(
            Effect.retry({
              times: 2,
              schedule: Schedule.exponential("1 second"),
              while: (error) =>
                error._tag === "BotsError" && (!error.status || error.status >= 500),
            }),
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not deliver bot topic", { threadId: event.threadId, cause }),
            ),
          ),
        ),
      ),
    ),
  );
});
