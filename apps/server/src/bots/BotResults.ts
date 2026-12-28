import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotTarget } from "@t3tools/contracts/bots";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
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
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import { isIndependentTopic } from "./botTopic.ts";
import { WorkerdBotsClient } from "./WorkerdBotsClient.ts";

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
    if (item.type !== "assistant_message" || item.streaming || item.delivery) continue;
    const text = item.text.trim();
    if (!text) continue;
    if (item.phase === "final_answer") final = text;
    else if (!item.phase && (/[?\n]/.test(text) || !looksLikeInterimNarration(text)))
      unphased = text;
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
      if (!(yield* client.threads(botId, "all")).threads.some(matches))
        yield* client.register(botId, { ...target, title: thread.title });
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
    if (
      !shell ||
      shell.latestRunId !== run.id ||
      shell.status !== "completed" ||
      shell.pendingRuntimeRequest ||
      shell.runningSubagentCount ||
      shell.latestRunBackgroundWake ||
      shell.latestRunQuiet ||
      backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])
    )
      return;
    const { messages, turnItems } = yield* store.getThreadRecords(
      threadId,
      ["messages", "turnItems"],
      {
        messageIds: [run.userMessageId],
        turnItemRunId: run.id,
        turnItemTypes: ["assistant_message", "proposed_plan"],
        turnItemStatuses: ["completed"],
      },
    );
    const prompt = messages[0];
    if (prompt?.idleCompaction || prompt?.scheduledTaskId || prompt?.notification) return;
    const body = finalReply(run, turnItems);
    if (!body) return;
    const { cards = [] } = yield* client.cards({ botId, status: "all" });
    const topic = cards.filter(matches);
    const dedupeKey = "result:" + run.id;
    // Answer delivery starts the next turn before marking the old card answered. Its
    // updatedAt may therefore fall inside that turn even though it predates the reply.
    const started = DateTime.toEpochMillis(run.startedAt ?? run.requestedAt);
    if (
      topic.some(
        (card) =>
          card.status === "open" ||
          card.status === "later" ||
          card.dedupeKey === dedupeKey ||
          (card.status === "dismissed" && card.updatedAt >= started) ||
          card.createdAt >= started,
      )
    )
      return;
    const current = (yield* client.threads(botId, "all")).threads.find(matches);
    // A worker can close its task while the Done card still accepts a follow-up.
    if (
      current?.status === "closed" &&
      (current.updatedAt >= started ||
        !topic.some(
          (card) =>
            card.status === "answered" &&
            card.answer?.action !== "ack" &&
            card.updatedAt >= current.updatedAt,
        ))
    )
      return;
    if ((yield* client.getBot(botId)).archived) return;
    yield* client.post({
      ...target,
      botId,
      title: thread.title,
      body,
      kind: "done",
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
