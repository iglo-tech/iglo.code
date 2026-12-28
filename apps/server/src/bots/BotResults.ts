import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotTarget } from "@t3tools/contracts/bots";
import {
  idleCompactionOf,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { looksLikeInterimNarration } from "@t3tools/shared/orchestrationV2Timeline";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import {
  isBackgroundWakeRunForShell,
  ProjectionStoreV2,
} from "../orchestration-v2/ProjectionStore.ts";
import { continuationSource } from "../orchestration-v2/usageLimitRecovery.ts";
import { forkParked } from "../serverActivation.ts";
import { isIndependentTopic } from "./botTopic.ts";
import { WorkerdBotsClient } from "./WorkerdBotsClient.ts";

const ACKNOWLEDGEMENT =
  /^(?:ok(?:ay)?|got it|understood|noted|will do|thanks|thank you|okej|dzięki|dziękuję|jasne|rozumiem|dobrze|przyjąłem|przyjęłam|przyjęte|zanotowane|zrozumiałem|zrozumiałam|w porządku|👍)$/iu;
const POLISH_PROGRESS =
  /^(?:sprawdzam|sprawdzę|zerknę|przejrzę|testuję|uruchamiam|czekam|dam znać|biorę się za)(?:\s|$)/iu;

function isInterim(text: string) {
  if (text.includes("?")) return false;
  return text.split(/\n|[.!…](?:\s|$)/u).every((part) => {
    const line = part
      .split(",")
      .map((clause) =>
        clause.trim().replace(/^(?:then|next|teraz|potem|następnie|najpierw)\s+/iu, ""),
      )
      .find((clause) => clause && !ACKNOWLEDGEMENT.test(clause));
    return !line || POLISH_PROGRESS.test(line) || looksLikeInterimNarration(line);
  });
}

function finalReply(run: OrchestrationV2Run, items: ReadonlyArray<OrchestrationV2TurnItem>) {
  let plan = "";
  let final = "";
  let unphased = "";
  for (const item of items) {
    if (item.parentItemId || item.providerThreadId !== run.providerThreadId) continue;
    if (item.type === "proposed_plan" && !item.streaming && item.markdown.trim()) {
      plan = item.markdown.trim();
      unphased = "";
    }
    if (
      item.type !== "assistant_message" ||
      item.streaming ||
      item.delivery ||
      (item.phase && item.phase !== "final_answer")
    )
      continue;
    const text = item.text.trim();
    if (!text || isInterim(text)) continue;
    if (item.phase === "final_answer") final = text;
    else unphased = text;
  }
  const answer = final || unphased;
  if (!plan || answer.includes(plan)) return answer;
  return plan.includes(answer) ? plan : plan + "\n\n" + answer;
}

export const make = Effect.fn("BotResults.make")(function* (environmentId: EnvironmentId) {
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
    const body = finalReply(run, turnItems);
    if (!body) return;
    // A job can finish after unrelated inputs. Follow its owner, never the latest reply
    // on the thread. A steer carrying a fresh dashboard input starts its own operation.
    const attempts = [run.id];
    let origin = run;
    let messages = inputs;
    let reply = messages.findLast(({ context }) => context?.botReplyTo);
    if (!reply && isBackgroundWakeRunForShell(run, { messages })) return;
    while (!reply) {
      if (messages.some((message) => idleCompactionOf(message) || message.scheduledTaskId)) return;
      const prompt = messages.find((message) => message.id === origin.userMessageId);
      const resumed = continuationSource(origin);
      const wake =
        prompt?.creationSource === "server" || prompt?.creationSource === "provider"
          ? (prompt.delegatedCompletion?.parentRunId ?? prompt.notification?.sourceRunId)
          : undefined;
      const previousId = resumed ?? wake;
      if (!previousId) break;
      const previous = yield* store.getThreadRecords(threadId, ["runs", "messages"], {
        runIds: [previousId],
        messageRunIds: [previousId],
        messageRoles: ["user"],
      });
      const parent = previous.runs.find((candidate) => candidate.id === previousId);
      if (
        !parent ||
        parent.ordinal >= origin.ordinal ||
        parent.delegatedTaskId ||
        (resumed &&
          parent.status !== "interrupted" &&
          parent.status !== "failed" &&
          parent.status !== "cancelled")
      )
        break;
      origin = parent;
      attempts.push(parent.id);
      messages = previous.messages;
      reply = messages.findLast(({ context }) => context?.botReplyTo);
    }
    const pending = shell.pendingBackgroundTasks ?? [];
    if (
      (latest && shell.runningSubagentCount && !pending.some((task) => task.kind === "subagent")) ||
      backgroundWorkHoldsCompletion(
        pending.filter((task) => (task.runId ? attempts.includes(task.runId) : latest)),
      )
    )
      return;
    const replyTo = reply?.context?.botReplyTo;
    const { cards = [] } = yield* client.cards({ botId, status: "all" });
    const topic = cards.filter(matches);
    const dedupeKey = "result:" + origin.id;
    if (topic.some((card) => attempts.some((id) => card.dedupeKey === "result:" + id))) return;
    if (replyTo?.intakeBotId) {
      if (replyTo.intakeBotId !== botId || replyTo.cardIds.length) return;
    } else if (replyTo) {
      const sources = topic.filter((card) => replyTo.cardIds.includes(card.id));
      if (
        !sources.length ||
        sources.length !== replyTo.cardIds.length ||
        sources.some((card) => card.status === "dismissed")
      )
        return;
    } else {
      const started = DateTime.toEpochMillis(origin.startedAt ?? origin.requestedAt);
      if (
        topic.some(
          (card) => card.status === "open" || card.status === "later" || card.updatedAt >= started,
        )
      )
        return;
    }
    const current = (yield* client.threads(botId, "all", attempts)).threads.find(matches);
    const reported = current?.runReportVersion ?? current?.lastReportVersion;
    if (replyTo && reported !== undefined) {
      if (reported > replyTo.fleetVersion) return;
    } else {
      // Older Fleet workers have no revision for explicit posts and closures.
      const replyAt = reply && DateTime.toEpochMillis(reply.createdAt);
      if (current?.status === "closed" && (replyAt === undefined || replyAt <= current.updatedAt))
        return;
      if (
        replyTo &&
        replyAt !== undefined &&
        topic.some((card) => !replyTo.cardIds.includes(card.id) && card.createdAt >= replyAt)
      )
        return;
    }
    if ((yield* client.getBot(botId)).archived) return;
    yield* client.post({
      ...target,
      botId,
      title: thread.title,
      body,
      kind: "done",
      automaticResult: true,
      selectionMode: "none",
      dedupeKey,
    });
  });
});

export const start = Effect.fn("BotResults.start")(function* () {
  if (!(yield* WorkerdBotsClient).configured) return;
  const events = yield* EventSinkV2;
  const topics = yield* KeyedLock.makeRunner<ThreadId>();
  const receive = yield* make(yield* (yield* ServerEnvironment).getEnvironmentId);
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
