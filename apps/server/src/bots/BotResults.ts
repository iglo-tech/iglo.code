import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotTarget } from "@t3tools/contracts/bots";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { forkParked } from "../serverActivation.ts";
import { isIndependentTopic } from "./botTopic.ts";
import { WorkerdBotsClient } from "./WorkerdBotsClient.ts";

export const make = Effect.fn("BotResults.make")(function* (environmentId: EnvironmentId) {
  const client = yield* WorkerdBotsClient;
  return Effect.fn("BotResults.receive")(function* (event: OrchestrationV2DomainEvent) {
    if (event.type !== "thread.created") return;
    const thread = event.payload;
    const botId = thread.bot?.botId;
    if (
      !botId ||
      !isIndependentTopic(thread) ||
      (!thread.launchedFrom && !thread.launchedByThreadId)
    )
      return;
    const target: BotTarget = { environmentId, threadId: event.threadId };
    const matches = (row: BotTarget) =>
      row.environmentId === environmentId && row.threadId === event.threadId;
    // Older Fleet workers ignore ensureOnly. Avoid overwriting a known summary on those too.
    if (!(yield* client.threads(botId, "all")).threads.some(matches))
      yield* client.register(botId, { ...target, title: thread.title, ensureOnly: true });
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
      Stream.filter(({ event }) => event.type === "thread.created"),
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
              Effect.logWarning("Could not register bot topic", {
                threadId: event.threadId,
                cause,
              }),
            ),
          ),
        ),
      ),
    ),
  );
});
