import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  MessageId,
  PlanId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { BotReplyTo } from "@t3tools/contracts/composerContext";
import { backgroundWorkNotification } from "@t3tools/provider-core/server/notification";
import { assert, it, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { bot, layer, post, target } from "../../testkit/Bots.ts";
import {
  makeMessage,
  makeProviderThread,
  makeRun,
  makeThread,
  makeTurnItem,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { LocalJobRunner } from "../localJobs/LocalJobRunner.ts";
import { layerJobs } from "../localJobs/LocalJobRunner.testkit.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { make } from "./BotAnswerDelivery.ts";
import * as BotIntakeRouter from "./BotIntakeRouter.ts";
import * as BotResults from "./BotResults.ts";
import { WorkerdBotsClient, failure } from "./WorkerdBotsClient.ts";

const resultsLayer = Layer.merge(
  layer,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(SqlitePersistence.layerMemory),
  ),
);

function completedJobs(first: RunId, ...others: RunId[]) {
  const command = (sourceRunId: RunId) =>
    ({ kind: "command", outcome: "completed", sourceRunId }) as const;
  return backgroundWorkNotification([command(first), ...others.map(command)]);
}

const topicResults = Effect.fnUntraced(function* () {
  const client = yield* WorkerdBotsClient;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const { threadId, environmentId } = target;
  const receive = yield* BotResults.make(environmentId);
  const created = threadCreatedEvent(
    "launch",
    makeThread(threadId, DateTime.makeUnsafe(0), {
      bot: { botId: bot.id, brief: "Help ship it" },
      launchedByThreadId: ThreadId.make("release"),
    }),
  );
  yield* store.apply(created);
  yield* receive(created);
  const finish = Effect.fnUntraced(function* (
    ordinal: number,
    text: string,
    input: Parameters<typeof makeMessage>[3] = {},
    now = DateTime.makeUnsafe(ordinal),
  ) {
    const run = makeRun(threadId, RunId.make("turn-" + ordinal), now, { ordinal });
    const message = makeMessage(threadId, run.userMessageId, now, {
      runId: run.id,
      role: "user",
      createdBy: "agent",
      creationSource: "mcp",
      ...input,
    });
    yield* store.apply(messageUpdatedEvent("prompt-" + ordinal, message));
    const item = makeTurnItem(threadId, TurnItemId.make("result-" + ordinal), now, {
      type: "assistant_message",
      phase: "final_answer",
      runId: run.id,
      messageId: MessageId.make("answer-" + ordinal),
      text,
      streaming: false,
    });
    yield* store.apply(turnItemUpdatedEvent("item-" + ordinal, item));
    const event = runEvent("done-" + ordinal, "run.updated", run);
    yield* store.apply(event);
    return event;
  });
  const results = client
    .cards({ botId: bot.id, status: "all" })
    .pipe(Effect.map(({ cards }) => cards?.filter((card) => card.kind === "reply") ?? []));
  return { client, store, receive, finish, results };
});

it.effect("delivers a question while a helper runs and keeps its later result separate", () =>
  Effect.gen(function* () {
    const { store, finish, receive, results } = yield* topicResults();
    const question = "Which team should join the pilot?";
    const first = yield* finish(1, question);
    const runId = first.payload.id;
    const provider = makeProviderThread(
      target.threadId,
      ProviderThreadId.make("provider"),
      first.occurredAt,
    );
    yield* store.apply(
      providerThreadUpdatedEvent("pending", {
        ...provider,
        pendingBackgroundTasks: [{ kind: "subagent", taskId: "helper", runId }],
      }),
    );
    assert.equal((yield* store.getThreadShell(target.threadId))?.runningSubagentCount, 1);
    yield* receive(first);
    assert.deepEqual(
      (yield* results).map(({ body }) => body),
      [question],
    );
    yield* store.apply(providerThreadUpdatedEvent("finished", provider));
    const wake = {
      creationSource: "server",
      notification: backgroundWorkNotification([
        { kind: "subagent", outcome: "completed", sourceRunId: runId },
      ]),
    } as const;
    const result = "The tests passed.";
    yield* receive(yield* finish(2, result, wake));
    yield* receive(yield* finish(3, question, wake));
    yield* receive(first);
    assert.deepEqual((yield* results).map(({ body }) => body).sort(), [result, question]);
  }).pipe(Effect.provide(resultsLayer)),
);

it.live.each([
  "## Pilot plan\n\n1. Choose a team.\n2. Compare the results.",
  "どのチームが参加しますか？",
])("delivers a dashboard reply before a local job finishes (%s)", (reply) =>
  Effect.gen(function* () {
    const { client, finish, results } = yield* topicResults();
    const runner = yield* LocalJobRunner;
    const { threadId, environmentId } = target;
    const receive = yield* BotResults.make(environmentId, runner.hasWakeForRun);
    const { card } = yield* client.post(post);
    const sourceRunId = RunId.make("turn-1");
    const blocker = yield* runner.submit({ command: "sleep 30", cwd: "/", timeoutMinutes: 1 });
    const completion = yield* runner.completions.pipe(
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* runner.submit({
      command: "echo checked",
      sourceRunId,
      threadId,
      cwd: "/",
      timeoutMinutes: 1,
    });
    const prompts: Parameters<typeof finish>[2][] = [];
    const delivery = yield* make((_target, text, botReplyTo) =>
      Effect.sync(() => {
        prompts.push({ text, context: { version: 1, records: [], botReplyTo } });
      }),
    );
    yield* delivery.answer({ cardId: card.id, answer: { freeText: "Plan the pilot" } });
    assert.equal((yield* client.getCard(card.id)).status, "answered");
    const original = yield* finish(1, reply, prompts[0], yield* DateTime.now);
    assert.isTrue(yield* runner.hasWakeForRun(threadId, sourceRunId, original.occurredAt));
    yield* receive(original);
    assert.deepEqual(
      (yield* results).map(({ body }) => body),
      [reply],
    );
    yield* runner.cancel(blocker.id, "user");
    const done = Option.getOrThrow(yield* Fiber.join(completion));
    assert.equal(done.job.status, "succeeded");
    assert.isDefined(done.sourceRunId);
    const wake = {
      creationSource: "server",
      notification: completedJobs(done.sourceRunId),
    } as const;
    yield* receive(yield* finish(2, "OK", wake, yield* DateTime.now));
    yield* receive(original);
    assert.deepEqual(
      (yield* results).map(({ body }) => body),
      [reply],
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(resultsLayer, layerJobs))),
);

it.effect("keeps an independent launch result when a later follow-up closes the topic", () =>
  Effect.gen(function* () {
    const { client, receive, finish, results } = yield* topicResults();
    const answer = "The pilot starts Monday.";
    const launch = yield* finish(1, answer);
    const { version } = yield* client.threads(bot.id);
    const followup = yield* finish(2, "I closed the topic.", {
      context: {
        version: 1,
        records: [],
        botReplyTo: { intakeBotId: bot.id, cardIds: [], fleetVersion: version },
      },
    });
    yield* client.register(bot.id, {
      ...target,
      title: "Campaign",
      reportRunId: followup.payload.id,
      status: "closed",
    });
    yield* receive(launch);
    yield* receive(followup);
    assert.deepEqual(
      (yield* results).map(({ body }) => body),
      [answer],
    );
    assert.equal((yield* client.threads(bot.id, "closed")).threads[0]?.threadId, target.threadId);
  }).pipe(Effect.provide(resultsLayer)),
);

it.effect("delivers only nonquiet scheduled replies even when the shell has moved on", () =>
  Effect.gen(function* () {
    const { store, receive, finish, results } = yield* topicResults();
    const { threadId } = target;
    const schedule = { scheduledTaskId: ScheduledTaskId.make("pilot") };
    const quiet = yield* finish(1, "No changes.", schedule);
    assert.isTrue((yield* store.getThreadShell(threadId))?.latestRunQuiet);
    yield* receive(quiet);
    const text = "The pilot failed on build 42.";
    yield* store.apply(
      messageUpdatedEvent(
        "visible",
        makeMessage(threadId, MessageId.make("answer-2"), DateTime.makeUnsafe(2), {
          runId: RunId.make("turn-2"),
          text,
        }),
      ),
    );
    const report = yield* finish(2, text, schedule);
    const shell = yield* store.getThreadShell(threadId);
    assert.equal(shell?.status, "completed");
    assert.isFalse(shell?.latestRunQuiet);
    yield* receive(report);
    yield* receive(quiet);
    assert.deepEqual(
      (yield* results).map(({ body }) => body),
      [text],
    );
  }).pipe(Effect.provide(resultsLayer)),
);

it.effect("keeps findings after progress clauses and ignores progress with links", () =>
  Effect.gen(function* () {
    const { finish, receive, results } = yield* topicResults();
    const findings = [
      "I'll check the logs, but the release is blocked by a missing signing key.",
      "I'll check the logs. The release is blocked by a missing signing key.",
      "Sprawdzę logi, ale brak klucza do podpisu blokuje wydanie.",
      "Sprawdzę logi. Brak klucza do podpisu blokuje wydanie.",
    ];
    const progress = [
      "Je vérifie les journaux, puis je vous tiens au courant.",
      "Le calcul est en cours.",
      "I'll check https://example.org/logs?query=1, then report back.",
      "Sprawdzam `https://example.org/logs?query=1`. Dam znać.",
    ];
    for (const [index, text] of [...findings, ...progress].entries())
      yield* receive(yield* finish(index + 1, text, { createdBy: "user", creationSource: "web" }));
    assert.deepEqual((yield* results).map(({ body }) => body).sort(), findings.sort());
  }).pipe(Effect.provide(resultsLayer)),
);

it.live("keeps the original answer when local jobs finished before it", () =>
  Effect.gen(function* () {
    const { client, finish, results } = yield* topicResults();
    const runner = yield* LocalJobRunner;
    const { threadId, environmentId } = target;
    const receive = yield* BotResults.make(environmentId, runner.hasWakeForRun);
    const { card } = yield* client.post({ ...post, kind: "done", items: [], title: "Test plan" });
    yield* client.answer({ cardId: card.id, answer: { freeText: "Can we automate this?" } });
    const { version } = yield* client.threads(bot.id);
    const sourceRunId = RunId.make("turn-1");
    for (const command of ["echo checked-types", "echo checked-api"]) {
      const completion = yield* runner.completions.pipe(
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* runner.submit({ command, sourceRunId, cwd: "/", timeoutMinutes: 1, threadId });
      const done = Option.getOrThrow(yield* Fiber.join(completion));
      assert.equal(done.job.status, "succeeded");
      assert.equal(done.sourceRunId, sourceRunId);
    }
    const reply =
      "I automated the local checks. Uploading both identifiers would reveal the address.";
    const original = yield* finish(
      1,
      reply,
      {
        context: {
          version: 1,
          records: [],
          botReplyTo: { cardIds: [card.id], fleetVersion: version },
        },
      },
      yield* DateTime.now,
    );
    const wake = { creationSource: "server", notification: completedJobs(sourceRunId) } as const;
    const quiet = yield* finish(2, "OK", wake, yield* DateTime.now);
    const result = "The API check passed.";
    const followup = yield* finish(3, result, wake, yield* DateTime.now);
    for (const event of [original, quiet, followup, followup, original]) yield* receive(event);
    const added = (yield* results).filter((row) => row.id !== card.id);
    assert.deepEqual(added.map((row) => row.body).sort(), [reply, result]);
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(resultsLayer, layerJobs))),
);

it.effect(
  "uses the wake owner even when the job has already finished and its sibling still runs",
  () =>
    Effect.gen(function* () {
      const { store, finish, results } = yield* topicResults();
      const origin = yield* finish(1, "Le calcul est en cours.");
      const terminal = yield* finish(2, "Le total est de 35.", {
        creationSource: "server",
        notification: completedJobs(origin.payload.id),
      });
      const receive = yield* BotResults.make(target.environmentId, (threadId, runId, at) =>
        Effect.succeed(
          threadId === target.threadId &&
            runId === origin.payload.id &&
            at !== undefined &&
            DateTime.isLessThan(at, terminal.payload.requestedAt),
        ),
      );
      yield* store.apply(
        providerThreadUpdatedEvent(
          "sibling",
          makeProviderThread(
            target.threadId,
            ProviderThreadId.make("provider"),
            DateTime.makeUnsafe(2),
            {
              pendingBackgroundTasks: [
                { kind: "command", taskId: "other", awaited: true, runId: origin.payload.id },
              ],
            },
          ),
        ),
      );
      yield* receive(origin);
      yield* receive(terminal);
      assert.deepEqual(
        (yield* results).map((card) => card.body),
        ["Le total est de 35."],
      );
    }).pipe(Effect.provide(resultsLayer)),
);

it.effect("separates late launch and user follow-up answers from another run's explicit card", () =>
  Effect.gen(function* () {
    const { client, receive, finish, results } = yield* topicResults();
    const first = yield* finish(1, "The pilot starts Monday.");
    const { version } = yield* client.threads(bot.id);
    const intake = yield* finish(2, "I already asked about the budget.", {
      context: {
        version: 1,
        records: [],
        botReplyTo: { intakeBotId: bot.id, cardIds: [], fleetVersion: version },
      },
    });
    const { card } = yield* client.post({
      ...post,
      title: "Budget",
      reportRunId: intake.payload.id,
    });
    yield* client.setStatus({ cardId: card.id, status: "later" });
    yield* receive(first);
    yield* receive(intake);
    const followup = yield* finish(3, "The test group has ten members.", {
      createdBy: "user",
      creationSource: "web",
    });
    yield* receive(followup);
    yield* receive(
      yield* finish(4, "The venue is booked.", { createdBy: "user", creationSource: "web" }),
    );
    yield* client.setStatus({ cardId: card.id, status: "dismissed" });
    yield* receive(intake);
    yield* receive(first);
    assert.deepEqual((yield* results).map((row) => row.body).sort(), [
      "The pilot starts Monday.",
      "The test group has ten members.",
      "The venue is booked.",
    ]);
  }).pipe(Effect.provide(resultsLayer)),
);

it.effect("an older sender's prior post does not hide new work during an upgrade", () =>
  Effect.gen(function* () {
    const { client, finish, receive, results } = yield* topicResults();
    using clock = vi.spyOn(Date, "now").mockReturnValue(1);
    const { card } = yield* client.post(post);
    const task = yield* finish(2, "The venue is available.", {
      createdBy: "user",
      creationSource: "web",
    });
    clock.mockReturnValue(3);
    yield* client.setStatus({ cardId: card.id, status: "later" });
    const budget = yield* finish(3, "Please confirm the budget.", {
      createdBy: "user",
      creationSource: "web",
    });
    yield* client.post({ ...post, reportRunId: budget.payload.id });
    yield* receive(task);
    yield* receive(budget);
    assert.deepEqual(
      (yield* results).map(({ body }) => body),
      ["The venue is available."],
    );
  }).pipe(Effect.provide(resultsLayer)),
);

it.effect.each([
  "I'll report back when the tests finish.",
  "Wrócę z wynikami po zakończeniu testów.",
  "Wrócę z wynikiem po zakończeniu testów.",
  "OK",
])("keeps distinct job completions from one request, skipping %s", (progress) =>
  Effect.gen(function* () {
    const { client, receive, finish, results } = yield* topicResults();
    const { version } = yield* client.threads(bot.id);
    const origin = yield* finish(1, progress, {
      context: {
        version: 1,
        records: [],
        botReplyTo: { intakeBotId: bot.id, cardIds: [], fleetVersion: version },
      },
    });
    yield* receive(origin);
    const wake = {
      creationSource: "server",
      notification: completedJobs(origin.payload.id),
    } as const;
    const web = yield* finish(2, "The web tests passed.", wake);
    yield* receive(web);
    const api = yield* finish(3, "The API tests failed in getUser.", wake);
    yield* receive(api);
    const cards = yield* results;
    assert.deepEqual(cards.map((row) => row.body).sort(), [
      "The API tests failed in getUser.",
      "The web tests passed.",
    ]);
    yield* client.setStatus({ cardId: cards[0]!.id, status: "dismissed" });
    yield* receive(origin);
    yield* receive(web);
    yield* receive(api);
    assert.lengthOf(yield* results, 2);
  }).pipe(Effect.provide(resultsLayer)),
);

it.effect("delivers a mixed wake once when only one of its requests was reported", () =>
  Effect.gen(function* () {
    const { client, finish, receive, results } = yield* topicResults();
    const { version } = yield* client.register(bot.id, {
      ...target,
      title: "Pilot",
      status: "closed",
    });
    const context = {
      version: 1,
      records: [],
      botReplyTo: { intakeBotId: bot.id, cardIds: [], fleetVersion: version },
    } as const;
    const first = yield* finish(1, "OK", { context });
    const second = yield* finish(2, "OK", { context });
    yield* client.post({ ...post, reportRunId: first.payload.id });
    const notification = completedJobs(first.payload.id, second.payload.id);
    const batch = yield* finish(3, "The API tests passed.", {
      creationSource: "provider",
      notification,
    });
    yield* receive(batch);
    yield* receive(batch);
    yield* client.post({ ...post, title: "Already handled", reportRunId: second.payload.id });
    yield* receive(
      yield* finish(4, "Both results are above.", { creationSource: "provider", notification }),
    );
    assert.deepEqual(
      (yield* results).map((card) => card.body),
      ["The API tests passed."],
    );
  }).pipe(Effect.provide(resultsLayer)),
);

it.effect("keeps an unreported branch when a batch converges on the same request", () =>
  Effect.gen(function* () {
    const { client, finish, receive, results } = yield* topicResults();
    const origin = yield* finish(1, "OK");
    const wake = (first: RunId, ...rest: RunId[]) => ({
      creationSource: "provider" as const,
      notification: completedJobs(first, ...rest),
    });
    const first = yield* finish(2, "OK", wake(origin.payload.id));
    const second = yield* finish(3, "OK", wake(origin.payload.id));
    yield* client.post({ ...post, reportRunId: first.payload.id });
    const batch = yield* finish(
      4,
      "The second test failed.",
      wake(first.payload.id, second.payload.id),
    );
    yield* receive(batch);
    yield* receive(batch);
    assert.deepEqual(
      (yield* results).map(({ body }) => body),
      ["The second test failed."],
    );
  }).pipe(Effect.provide(resultsLayer)),
);

it.effect("keeps separate results and respects explicit cards on an older Fleet worker", () =>
  Effect.gen(function* () {
    const { client, finish, results } = yield* topicResults();
    const receive = yield* BotResults.make(target.environmentId).pipe(
      Effect.provideService(WorkerdBotsClient, {
        ...client,
        threads: (id, status) =>
          client.threads(id, status).pipe(
            Effect.map(({ version, threads }) => ({
              version,
              threads: threads.map(({ lastReportVersion: _, ...thread }) => thread),
            })),
          ),
      }),
    );
    const { version } = yield* client.threads(bot.id);
    const origin = yield* finish(1, "OK", {
      context: {
        version: 1,
        records: [],
        botReplyTo: { intakeBotId: bot.id, cardIds: [], fleetVersion: version },
      },
    });
    const wake = {
      creationSource: "server",
      notification: completedJobs(origin.payload.id),
    } as const;
    yield* receive(yield* finish(2, "The first check passed.", wake));
    yield* receive(yield* finish(3, "The second check passed.", wake));
    const { card } = yield* client.post(post);
    yield* client.setStatus({ cardId: card.id, status: "dismissed" });
    yield* receive(yield* finish(4, "I already asked.", wake));
    assert.deepEqual((yield* results).map(({ body }) => body).sort(), [
      "The first check passed.",
      "The second check passed.",
    ]);
  }).pipe(Effect.provide(resultsLayer)),
);

it.effect("keeps a split plan and its unreported follow-up replyable only in their own topic", () =>
  Effect.gen(function* () {
    const client = yield* WorkerdBotsClient;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const { environmentId, threadId } = target;
    const receive = yield* BotResults.make(environmentId, () => Effect.succeed(true));
    const created = threadCreatedEvent(
      "launch",
      makeThread(threadId, DateTime.makeUnsafe(0), {
        bot: { botId: bot.id, brief: "Help ship it" },
        title: "Pilot",
        interactionMode: "plan",
        launchedByThreadId: ThreadId.make("release"),
      }),
    );
    yield* store.apply(created);
    yield* receive(created);
    assert.equal((yield* client.threads(bot.id)).threads[0]?.title, "Pilot");
    yield* client.post({ ...post, environmentId: EnvironmentId.make("peer") });
    const cards = client
      .cards({ botId: bot.id, status: "all" })
      .pipe(
        Effect.map(({ cards }) => cards?.filter((c) => c.environmentId === environmentId) ?? []),
      );
    const finish = Effect.fnUntraced(function* (
      ordinal: number,
      completedAt: number,
      text?: string,
      botReplyTo?: BotReplyTo,
    ) {
      const now = DateTime.makeUnsafe(completedAt);
      // The reply steers a wake already running when the worker closed its previous task.
      const start = text ? DateTime.makeUnsafe(1) : now;
      const run = makeRun(threadId, RunId.make("run-" + ordinal), start, {
        ordinal,
        completedAt: now,
      });
      if (text) {
        const prompt = makeMessage(threadId, run.userMessageId, start, {
          role: "user",
          createdBy: "agent",
          runId: run.id,
          notification: { source: { kind: "command" }, outcome: "updated", summary: "Running" },
        });
        yield* store.apply(messageUpdatedEvent("wake-" + ordinal, prompt));
        yield* store.apply(
          messageUpdatedEvent(
            "steer-" + ordinal,
            makeMessage(threadId, MessageId.make("steer-" + ordinal), now, {
              role: "user",
              createdBy: "agent",
              creationSource: "mcp",
              context: { version: 1, records: [], botReplyTo },
              runId: run.id,
              text,
            }),
          ),
        );
      }
      const itemId = TurnItemId.make("item-" + ordinal);
      const item =
        ordinal === 1
          ? makeTurnItem(threadId, itemId, now, {
              runId: run.id,
              type: "proposed_plan",
              planId: PlanId.make("pilot"),
              markdown: "## Plan",
              streaming: false,
            })
          : makeTurnItem(threadId, itemId, now, {
              runId: run.id,
              type: "assistant_message",
              messageId: MessageId.make("reply-" + ordinal),
              phase: "final_answer",
              text: "Who should join?",
              streaming: false,
            });
      yield* store.apply(turnItemUpdatedEvent("item-" + ordinal, item));
      const event = runEvent("done-" + ordinal, "run.updated", run, now);
      yield* store.apply(event);
      return event;
    });
    const first = yield* finish(1, 0);
    yield* receive(first);
    yield* receive(first);
    const [plan] = yield* cards;
    assert.isDefined(plan);
    assert.deepInclude(plan, { ...target, kind: "reply", title: "Pilot", body: "## Plan" });
    const { thread: previous } = yield* client.register(bot.id, {
      ...target,
      title: "Pilot",
      status: "closed",
    });
    const completions: Array<typeof first> = [];
    const delivery = yield* make((destination, text, botReplyTo) =>
      Effect.gen(function* () {
        assert.deepEqual(destination, target);
        assert.deepEqual(botReplyTo?.cardIds, [plan.id]);
        assert.include(text, "Continue");
        const second = yield* finish(2, previous.updatedAt + 1, text, botReplyTo);
        completions.push(second);
        yield* receive(second);
        yield* receive(second);
        assert.equal((yield* client.getCard(plan.id)).status, "open");
      }).pipe(Effect.orDie),
    );
    yield* delivery.answer({ cardId: plan.id, answer: { freeText: "Continue" } });
    const [second] = completions;
    assert.isDefined(second);
    const open = (yield* cards).filter((card) => card.status === "open");
    assert.lengthOf(open, 1);
    const [reply] = open;
    assert.isDefined(reply);
    assert.notEqual(reply.id, plan.id);
    assert.equal(reply.body, "Who should join?");
    yield* delivery.answer({ cardId: reply.id, answer: { action: "ack" } });
    yield* receive(first);
    yield* receive(second);
    assert.lengthOf(yield* cards, 2);
    assert.lengthOf(completions, 1);
    yield* client.register(bot.id, { ...target, title: "Pilot", status: "active" });
    const { card: decision } = yield* client.post(post);
    const reported = yield* finish(3, decision.createdAt);
    yield* receive(reported);
    for (const status of ["later", "dismissed"] as const) {
      yield* client.setStatus({ cardId: decision.id, status });
      yield* receive(reported);
    }
    assert.lengthOf(yield* cards, 3);
    const { card: resolved } = yield* client.post(post);
    const answered = yield* finish(4, resolved.createdAt);
    const { card: prior } = yield* client.answer({
      cardId: resolved.id,
      answer: { action: "ack" },
    });
    yield* receive(answered);
    assert.lengthOf(yield* cards, 4);
    const closed = yield* finish(5, prior.updatedAt + 1);
    yield* client.register(bot.id, { ...target, title: "Pilot", status: "closed" });
    yield* receive(created);
    yield* receive(closed);
    assert.lengthOf(yield* cards, 4);
    assert.equal((yield* client.threads(bot.id, "closed")).threads[0]?.threadId, threadId);
  }).pipe(Effect.provide(resultsLayer)),
);

it.effect.each(["open", "later", "reposted", "dismissed", "closed", "manual", "quota"] as const)(
  "delivers a fast follow-up independently of an older decision (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const client = yield* WorkerdBotsClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const receive = yield* BotResults.make(target.environmentId);
      const { threadId } = target;
      const thread = makeThread(threadId, DateTime.makeUnsafe(0), {
        bot: { botId: bot.id, brief: "Help ship it" },
      });
      yield* store.apply(threadCreatedEvent("launch", thread));
      const { card: first } = yield* client.post({ ...post, dedupeKey: "campaign" });
      const other = { ...post, title: "Budget", dedupeKey: "budget" };
      const { card: sibling } = yield* client.post(other);
      if (scenario === "later") yield* client.setStatus({ cardId: sibling.id, status: "later" });
      const resume = scenario === "manual" || scenario === "quota";
      const closed = resume
        ? (yield* client.register(bot.id, { ...target, title: "Pilot", status: "closed" })).thread
        : undefined;
      const delivery = yield* make((destination, text, botReplyTo) =>
        Effect.gen(function* () {
          assert.deepEqual(destination, target);
          // A linked host's clock can lag Fleet even when the user replied after closure.
          const now = DateTime.makeUnsafe(closed ? closed.updatedAt - 1 : sibling.createdAt);
          let run = makeRun(threadId, RunId.make("follow-up"), now);
          const prompt = makeMessage(threadId, run.userMessageId, now, {
            runId: run.id,
            role: "user",
            text,
            context: { version: 1, records: [], botReplyTo },
          });
          yield* store.apply(messageUpdatedEvent("reply", prompt));
          if (resume) {
            yield* store.apply(
              runEvent("cut", "run.updated", {
                ...run,
                status: scenario === "quota" ? "failed" : "interrupted",
              }),
            );
            run = makeRun(threadId, RunId.make("resume"), now, {
              ordinal: 2,
              ...(scenario === "quota"
                ? { usageLimitContinuationOfRunId: run.id }
                : { manualContinuationOfRunId: run.id }),
            });
          }
          if (scenario === "open")
            yield* client.enrich({
              cardId: sibling.id,
              action: "explain",
              format: "markdown",
              content: "Details",
            });
          if (scenario === "reposted") yield* client.post({ ...other, body: "Updated" });
          if (scenario === "dismissed") {
            const { card } = yield* client.post({ ...post, title: "Start date" });
            yield* client.setStatus({ cardId: card.id, status: "dismissed" });
          }
          if (scenario === "closed")
            yield* client.register(bot.id, { ...target, title: "Pilot", status: "closed" });
          const item = makeTurnItem(threadId, TurnItemId.make("plan"), now, {
            type: "proposed_plan",
            planId: PlanId.make("pilot"),
            markdown: "## Launch on Monday",
            runId: run.id,
            streaming: false,
          });
          yield* store.apply(turnItemUpdatedEvent("plan", item));
          const event = runEvent("done", "run.updated", run);
          yield* store.apply(event);
          yield* receive(event);
          yield* receive(event);
          assert.equal((yield* client.getCard(first.id)).status, "open");
        }).pipe(Effect.orDie),
      );
      yield* delivery.answer({ cardId: first.id, answer: { selectedOptionIds: ["a"] } });
      const { cards = [] } = yield* client.cards({ botId: bot.id, status: "all" });
      assert.equal(cards.find((card) => card.id === first.id)?.status, "answered");
      assert.equal(
        cards.find((card) => card.id === sibling.id)?.status,
        scenario === "later" ? "later" : "open",
      );
      assert.deepEqual(
        cards.filter((card) => card.kind === "reply").map((card) => card.body),
        scenario === "open" || scenario === "later" || resume ? ["## Launch on Monday"] : [],
      );
    }).pipe(Effect.provide(resultsLayer)),
);

it.effect.each([0, 1, 2])(
  "keeps queued replies when turn %i reports before the listener catches up",
  (reported) =>
    Effect.gen(function* () {
      const client = yield* WorkerdBotsClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const receive = yield* BotResults.make(target.environmentId);
      const { threadId } = target;
      const now = DateTime.makeUnsafe(0);
      const thread = makeThread(threadId, now, { bot: { botId: bot.id, brief: "Help ship it" } });
      yield* store.apply(threadCreatedEvent("launch", thread));
      const events: Array<ReturnType<typeof runEvent>> = [];
      const delivery = yield* make((_target, text, botReplyTo) =>
        Effect.gen(function* () {
          const ordinal = events.length + 1;
          const run = makeRun(threadId, RunId.make("follow-up-" + ordinal), now, { ordinal });
          const prompt = makeMessage(threadId, run.userMessageId, now, {
            runId: run.id,
            role: "user",
            text,
            context: { version: 1, records: [], botReplyTo },
          });
          yield* store.apply(messageUpdatedEvent("reply-" + ordinal, prompt));
          const item = makeTurnItem(threadId, TurnItemId.make("item-" + ordinal), now, {
            type: "assistant_message",
            runId: run.id,
            messageId: MessageId.make("answer-" + ordinal),
            text: ordinal === 1 ? "Launch on Monday." : "Budget approved.",
            streaming: false,
          });
          yield* store.apply(turnItemUpdatedEvent("item-" + ordinal, item));
          const event = runEvent("done-" + ordinal, "run.updated", run);
          yield* store.apply(event);
          events.push(event);
        }).pipe(Effect.orDie),
      );
      const { card: first } = yield* client.post(post);
      const { card: second } = yield* client.post({ ...post, title: "Budget" });
      for (const cardId of [first.id, second.id])
        yield* delivery.answer({ cardId, answer: { selectedOptionIds: ["a"] } });
      if (reported) {
        yield* client.post({
          ...post,
          reportRunId: RunId.make("follow-up-" + reported),
          title: "Next steps",
          body: reported === 1 ? "Launch on Monday." : "Budget approved.",
        });
        yield* store.apply(
          providerThreadUpdatedEvent(
            "ongoing",
            makeProviderThread(threadId, ProviderThreadId.make("provider"), now, {
              pendingBackgroundTasks: [
                { kind: "subagent", taskId: "helper", runId: RunId.make("follow-up-" + reported) },
              ],
            }),
          ),
        );
      }
      for (const event of events) yield* receive(event);
      const { cards: all = [] } = yield* client.cards({ botId: bot.id, status: "all" });
      assert.deepEqual(
        all
          .filter((card) => card.id !== first.id && card.id !== second.id)
          .map((card) => card.body)
          .sort(),
        ["Budget approved.", "Launch on Monday."],
      );
      const { cards: open = [] } = yield* client.cards({ botId: bot.id });
      assert.deepEqual(
        open.map((card) => card.body).sort(),
        reported === 0 ? ["Budget approved."] : ["Budget approved.", "Launch on Monday."],
      );
    }).pipe(Effect.provide(resultsLayer)),
);

it.effect.each(["intake", "job", "delegate", "native", "closed", "reported"] as const)(
  "links only the originating dashboard operation to a final result (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const client = yield* WorkerdBotsClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const receive = yield* BotResults.make(target.environmentId);
      const { threadId } = target;
      const now = DateTime.makeUnsafe(0);
      const thread = makeThread(threadId, now, { bot: { botId: bot.id, brief: "Help ship it" } });
      yield* store.apply(threadCreatedEvent("launch", thread));
      const { card: budget } = yield* client.post({ ...post, title: "Budget" });
      yield* client.setStatus({ cardId: budget.id, status: "later" });
      const origin = makeRun(threadId, RunId.make("campaign"), now, { ordinal: 1 });
      const send = (_target: typeof target, text: string, botReplyTo?: BotReplyTo) =>
        store
          .apply(
            messageUpdatedEvent(
              "input",
              makeMessage(threadId, origin.userMessageId, now, {
                runId: origin.id,
                role: "user",
                text,
                context: { version: 1, records: [], botReplyTo },
              }),
            ),
          )
          .pipe(Effect.asVoid, Effect.orDie);
      let run = origin;
      if (scenario === "intake") {
        const intake = yield* BotIntakeRouter.make(
          { launch: () => Effect.die("Expected existing thread"), send },
          () =>
            Effect.succeed(JSON.stringify({ decision: "existing", threadId, confidence: "high" })),
        );
        yield* intake({ botId: bot.id, text: "Update the campaign plan", forceNewThread: false });
      } else {
        const { card } = yield* client.post({
          ...post,
          kind: "done",
          items: [],
          title: "Campaign",
        });
        yield* client.register(bot.id, { ...target, title: "Campaign", status: "closed" });
        const delivery = yield* make(send);
        yield* delivery.answer({ cardId: card.id, answer: { freeText: "Check metrics" } });
        if (scenario === "closed")
          yield* client.register(bot.id, {
            ...target,
            title: "Campaign",
            status: "closed",
            reportRunId: origin.id,
          });
        if (scenario === "reported")
          yield* client.post({ ...post, title: "Already reported", reportRunId: origin.id });
        yield* store.apply(
          turnItemUpdatedEvent(
            "progress",
            makeTurnItem(threadId, TurnItemId.make("progress"), now, {
              type: "assistant_message",
              runId: origin.id,
              messageId: MessageId.make("ack"),
              text: "I'll check the metrics.",
              streaming: false,
            }),
          ),
        );
        const event = runEvent("origin", "run.updated", origin);
        yield* store.apply(event);
        yield* receive(event);
        run = makeRun(threadId, RunId.make("wake"), now, { ordinal: 2 });
        yield* store.apply(
          messageUpdatedEvent(
            "wake",
            makeMessage(threadId, run.userMessageId, now, {
              runId: run.id,
              role: "user",
              createdBy: "agent",
              creationSource: scenario === "native" ? "provider" : "server",
              text: "Finished",
              ...(scenario === "delegate"
                ? { delegatedCompletion: { parentRunId: origin.id, generation: 1, taskIds: [] } }
                : {
                    notification: {
                      source: { kind: "command" as const },
                      outcome: "completed" as const,
                      sourceRunId: origin.id,
                      summary: "Finished",
                    },
                  }),
            }),
          ),
        );
      }
      yield* store.apply(
        turnItemUpdatedEvent(
          "final",
          makeTurnItem(threadId, TurnItemId.make("final"), now, {
            type: "assistant_message",
            runId: run.id,
            messageId: MessageId.make("answer"),
            text: "The pilot passed. Launch Monday.",
            streaming: false,
          }),
        ),
      );
      const event = runEvent("done", "run.updated", run);
      yield* store.apply(event);
      yield* receive(event);
      yield* receive(event);
      const { cards = [] } = yield* client.cards({ botId: bot.id });
      assert.deepEqual(
        cards.filter((card) => card.kind === "reply").map((card) => card.body),
        scenario === "closed" || scenario === "reported"
          ? []
          : ["The pilot passed. Launch Monday."],
      );
      assert.equal((yield* client.getCard(budget.id)).status, "later");
    }).pipe(Effect.provide(resultsLayer)),
);

it.effect("keeps substantive results after a wake and skips progress and acknowledgements", () =>
  Effect.gen(function* () {
    const client = yield* WorkerdBotsClient;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const receive = yield* BotResults.make(target.environmentId);
    const now = DateTime.makeUnsafe(0);
    const result = "The pilot starts Monday.";
    const cases = [
      ["command", "completed", [result, "Got it."]],
      ["command", "updated", [result]],
      ["compact", "completed", ["Maintenance finished."]],
      ["system", "updated", ["Thanks, noted.", "Dzięki, przyjęte.", "Jasne, sprawdzę."]],
      ["system", "updated", ["I'll check the metrics.\nThen I'll update you."]],
      ["system", "updated", ["Czy zaczynamy w poniedziałek?"]],
      [
        "system",
        "updated",
        ["Premiera w poniedziałek.", "Sprawdzę, czy wszystko działa.\nDam znać."],
      ],
      ["command", "completed", ["I'll check the logs, then report back."]],
    ] as const;
    for (const [index, [kind, outcome, lines]] of cases.entries()) {
      const threadId = ThreadId.make("wake-" + index);
      const run = makeRun(threadId, RunId.make("run-" + index), now);
      const thread = makeThread(threadId, now, { bot: { botId: bot.id, brief: "Help ship it" } });
      yield* store.apply(threadCreatedEvent("launch-" + index, thread));
      const prompt = makeMessage(threadId, run.userMessageId, now, {
        role: "user",
        createdBy: "agent",
        runId: run.id,
        ...(kind === "compact"
          ? { creationSource: "server" as const, text: "/compact" }
          : { notification: { source: { kind }, outcome, summary: "Task update" } }),
      });
      yield* store.apply(messageUpdatedEvent("prompt-" + index, prompt));
      for (const [ordinal, text] of lines.entries()) {
        const id = index + "-" + ordinal;
        const item = makeTurnItem(threadId, TurnItemId.make(id), now, {
          type: "assistant_message",
          messageId: MessageId.make(id),
          runId: run.id,
          ordinal: ordinal + 1,
          ...(kind === "system" ? { phase: "final_answer" as const } : {}),
          text,
          streaming: false,
        });
        yield* store.apply(turnItemUpdatedEvent("item-" + id, item));
      }
      const event = runEvent("done-" + index, "run.updated", run);
      yield* store.apply(event);
      if (kind !== "system") {
        const progress = makeRun(
          threadId,
          RunId.make("progress-" + index),
          DateTime.makeUnsafe(1),
          {
            ordinal: 2,
          },
        );
        yield* store.apply(
          messageUpdatedEvent(
            "progress-" + index,
            makeMessage(threadId, progress.userMessageId, now, {
              role: "user",
              createdBy: "agent",
              runId: progress.id,
              notification: { source: { kind: "command" }, outcome: "updated", summary: "Running" },
            }),
          ),
        );
        yield* store.apply(runEvent("finished-" + index, "run.updated", progress));
      }
      yield* receive(event);
    }
    const cards = (yield* client.cards({ botId: bot.id })).cards;
    assert.deepEqual(cards?.map((card) => card.body).sort(), [
      "Czy zaczynamy w poniedziałek?",
      "Premiera w poniedziałek.",
      result,
    ]);
  }).pipe(Effect.provide(resultsLayer)),
);

it.effect("coalesces structured replies and silently records empty done acknowledgements", () =>
  Effect.gen(function* () {
    const client = yield* WorkerdBotsClient;
    const sent: string[] = [];
    const delivery = yield* make((_target, text) =>
      Effect.sync(() => {
        sent.push(text);
      }),
    );
    const first = yield* client.post(post);
    const second = yield* client.post({ ...post, title: "Next" });
    yield* delivery.answerBatch({
      entries: [
        {
          cardId: first.card.id,
          answer: { selectedOptionIds: ["a"], itemComments: { b: "Minimal" }, freeText: "Please" },
        },
        { cardId: second.card.id, answer: { action: "decline" } },
      ],
    });
    assert.deepEqual(sent, [
      "## Choose (question)\nSelected: One\n- [Two]: Minimal\nNote: Please\n\n## Next (question)\nAction: decline",
    ]);
    const done = yield* client.post({
      ...post,
      kind: "done",
      items: [{ ...post.items[0], kind: "point" }],
    });
    const result = yield* delivery.answer({
      cardId: done.card.id,
      answer: { action: "ack", itemComments: { a: " " } },
    });
    assert.isNull(result.deliveredTo);
    assert.equal((yield* client.getCard(done.card.id)).status, "answered");
    assert.lengthOf(sent, 1);
    const reply = yield* client.post({ ...post, kind: "reply", items: [] });
    assert.isNull(
      (yield* delivery.answer({ cardId: reply.card.id, answer: { action: "ack" } })).deliveredTo,
    );
    const pending = yield* client.post(post);
    yield* Effect.flip(
      delivery.answerBatch({
        entries: [
          { cardId: pending.card.id, answer: { freeText: "Deliver me" } },
          { cardId: done.card.id, answer: { action: "ack" } },
        ],
      }),
    );
    assert.lengthOf(sent, 1);
    assert.equal((yield* client.getCard(pending.card.id)).status, "open");
    for (const kind of ["reply", "done"] as const) {
      const result = yield* client.post({
        ...post,
        kind,
        items: [{ ...post.items[0], kind: "point" }],
      });
      yield* delivery.answer({
        cardId: result.card.id,
        answer: {
          action: "ack",
          ...(kind === "reply" ? { freeText: "Follow up" } : { itemComments: { a: "Follow up" } }),
        },
      });
      assert.include(sent.at(-1)!, "Follow up");
    }
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "rejects invalid selections and comments before sending and leaves failed deliveries retryable",
  () =>
    Effect.gen(function* () {
      const client = yield* WorkerdBotsClient;
      const { card } = yield* client.post(post);
      const cardId = card.id;
      let attempts = 0;
      const delivery = yield* make(() =>
        Effect.suspend(() => (++attempts === 1 ? Effect.fail(failure("offline")) : Effect.void)),
      );
      const points = yield* client.post({ ...post, items: [{ ...post.items[1], kind: "point" }] });
      yield* Effect.flip(
        delivery.answer({ cardId: points.card.id, answer: { selectedOptionIds: ["b"] } }),
      );
      for (const answer of [
        { selectedOptionIds: ["missing"] },
        { selectedOptionIds: ["a", "a"] },
        { itemComments: { other: "invalid" } },
      ]) {
        yield* Effect.flip(delivery.answer({ cardId, answer }));
      }
      assert.equal(attempts, 0);
      const entry = { cardId, answer: { selectedOptionIds: ["a"] } };
      assert.equal((yield* Effect.flip(delivery.answer(entry))).message, "offline");
      assert.equal((yield* client.getCard(cardId)).status, "open");
      assert.equal((yield* delivery.answer(entry)).card.status, "answered");
      assert.equal(attempts, 2);
    }).pipe(Effect.provide(layer)),
);

it.effect("only commits successful groups and silent acknowledgements across hosts", () =>
  Effect.gen(function* () {
    const client = yield* WorkerdBotsClient;
    const local = yield* client.post(post);
    const remote = yield* client.post({ ...post, environmentId: EnvironmentId.make("peer") });
    const done = yield* client.post({
      ...post,
      kind: "done",
      items: [{ ...post.items[0], kind: "point" }],
    });
    const delivery = yield* make((target) =>
      target.environmentId === post.environmentId ? Effect.fail(failure("offline")) : Effect.void,
    );
    yield* Effect.flip(
      delivery.answerBatch({
        entries: [
          { cardId: local.card.id, answer: { freeText: "Retry" } },
          { cardId: remote.card.id, answer: { freeText: "Proceed" } },
          { cardId: done.card.id, answer: { action: "ack" } },
        ],
      }),
    );
    assert.equal((yield* client.getCard(local.card.id)).status, "open");
    assert.equal((yield* client.getCard(remote.card.id)).status, "answered");
    assert.equal((yield* client.getCard(done.card.id)).status, "answered");
  }).pipe(Effect.provide(layer)),
);

it.effect("delivers automatic result cards even when the thread title mentions a PR number", () =>
  Effect.gen(function* () {
    const client = yield* WorkerdBotsClient;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId, environmentId } = target;
    const receive = yield* BotResults.make(environmentId);
    const created = threadCreatedEvent(
      "launch",
      makeThread(threadId, DateTime.makeUnsafe(0), {
        title: "Investigate PR #417",
        bot: { botId: bot.id, brief: "Help ship it" },
        launchedByThreadId: ThreadId.make("release"),
      }),
    );
    yield* store.apply(created);
    yield* receive(created);
    const now = DateTime.makeUnsafe(1);
    const run = makeRun(threadId, RunId.make("turn-1"), now, { ordinal: 1 });
    yield* store.apply(
      messageUpdatedEvent(
        "prompt-1",
        makeMessage(threadId, run.userMessageId, now, {
          runId: run.id,
          role: "user",
          createdBy: "agent",
          creationSource: "mcp",
        }),
      ),
    );
    yield* store.apply(
      turnItemUpdatedEvent(
        "item-1",
        makeTurnItem(threadId, TurnItemId.make("result-1"), now, {
          type: "assistant_message",
          phase: "final_answer",
          runId: run.id,
          messageId: MessageId.make("answer-1"),
          text: "Checkout retries double-charge when the webhook times out.",
          streaming: false,
        }),
      ),
    );
    const done = runEvent("done-1", "run.updated", run);
    yield* store.apply(done);
    yield* receive(done);
    const { cards = [] } = yield* client.cards({ botId: bot.id, status: "all" });
    assert.deepEqual(
      cards.map(({ kind, title, body }) => ({ kind, title, body })),
      [
        {
          kind: "reply",
          title: "Investigate PR #417",
          body: "Checkout retries double-charge when the webhook times out.",
        },
      ],
    );
  }).pipe(Effect.provide(resultsLayer)),
);

it.effect("ignores internal peer-agent MCP thread_send pings and their wakes", () =>
  Effect.gen(function* () {
    const { client, store, finish, receive, results } = yield* topicResults();
    yield* receive(yield* finish(1, "Initial launch result."));
    const peer = yield* finish(2, "Ack from peer coordination.");
    yield* receive(peer);
    yield* receive(
      yield* finish(3, "Peer background check finished.", {
        creationSource: "server",
        notification: completedJobs(peer.payload.id),
      }),
    );
    const resumedNow = DateTime.makeUnsafe(4);
    const resumed = makeRun(target.threadId, RunId.make("turn-4"), resumedNow, {
      ordinal: 4,
      manualContinuationOfRunId: peer.payload.id,
    });
    yield* store.apply(
      turnItemUpdatedEvent(
        "item-4",
        makeTurnItem(target.threadId, TurnItemId.make("result-4"), resumedNow, {
          type: "assistant_message",
          phase: "final_answer",
          runId: resumed.id,
          messageId: MessageId.make("answer-4"),
          text: "Resumed peer coordination.",
          streaming: false,
        }),
      ),
    );
    const resumedEvent = runEvent("done-4", "run.updated", resumed);
    yield* store.apply(resumedEvent);
    yield* receive(resumedEvent);
    assert.deepEqual(
      (yield* results).map(({ body }) => body),
      ["Initial launch result."],
    );
    yield* receive(
      yield* finish(5, "Direct user answer.", { createdBy: "user", creationSource: "web" }),
    );
    const { version } = yield* client.threads(bot.id);
    yield* receive(
      yield* finish(6, "Linked dashboard answer.", {
        context: {
          version: 1,
          records: [],
          botReplyTo: { intakeBotId: bot.id, cardIds: [], fleetVersion: version },
        },
      }),
    );
    const all = yield* results;
    assert.deepEqual(all.map(({ body }) => body).sort(), [
      "Direct user answer.",
      "Initial launch result.",
      "Linked dashboard answer.",
    ]);
    assert.deepEqual(
      all.filter((card) => card.status === "open").map(({ body }) => body),
      ["Linked dashboard answer."],
    );
  }).pipe(Effect.provide(resultsLayer)),
);

it.effect(
  "supersedes prior open non-question automatic replies while keeping snoozed, explicit and question cards",
  () =>
    Effect.gen(function* () {
      const { client, finish, receive, results } = yield* topicResults();
      const { card: explicit } = yield* client.post({
        ...post,
        kind: "reply",
        items: [],
        title: "Explicit",
        body: "Worker explicit reply.",
        reportRunId: RunId.make("explicit-run"),
      });
      const first = yield* finish(1, "First status update.");
      yield* receive(first);
      const second = yield* finish(2, "Snoozed status update.", {
        createdBy: "user",
        creationSource: "web",
      });
      yield* receive(second);
      const snoozed = (yield* results).find((c) => c.body === "Snoozed status update.")!;
      yield* client.setStatus({ cardId: snoozed.id, status: "later" });
      const third = yield* finish(3, "Should we deploy tonight?", {
        createdBy: "user",
        creationSource: "web",
      });
      yield* receive(third);
      const fourth = yield* finish(
        4,
        "Checked `foo?.bar` at https://example.org/logs?v=1 with no errors.",
        { createdBy: "user", creationSource: "web" },
      );
      yield* receive(fourth);
      const fifth = yield* finish(5, "Final status update.", {
        createdBy: "user",
        creationSource: "web",
      });
      yield* receive(fifth);
      // Replay of already-dismissed runs must stay idempotent.
      yield* receive(first);
      yield* receive(fourth);
      const all = yield* results;
      const byBody = new Map(all.map((card) => [card.body, card.status]));
      assert.equal(byBody.get(explicit.body), "open");
      assert.equal(byBody.get("First status update."), "dismissed");
      assert.equal(byBody.get("Snoozed status update."), "later");
      assert.equal(byBody.get("Should we deploy tonight?"), "open");
      assert.equal(
        byBody.get("Checked `foo?.bar` at https://example.org/logs?v=1 with no errors."),
        "dismissed",
      );
      assert.equal(byBody.get("Final status update."), "open");
      assert.equal(all.length, 6);
      // A failed post must not dismiss the previous open automatic reply card.
      const failingReceive = yield* BotResults.make(target.environmentId).pipe(
        Effect.provideService(WorkerdBotsClient, {
          ...client,
          post: () => Effect.fail(failure("Fleet unavailable.")),
        }),
      );
      const sixth = yield* finish(6, "Unposted update.", {
        createdBy: "user",
        creationSource: "web",
      });
      yield* Effect.flip(failingReceive(sixth));
      assert.equal(
        (yield* results).find((card) => card.body === "Final status update.")?.status,
        "open",
      );
    }).pipe(Effect.provide(resultsLayer)),
);

it.effect(
  "holds unordered bullet lists behind background work and suppresses progress wakes without a question or plan",
  () =>
    Effect.gen(function* () {
      const { store, finish, results } = yield* topicResults();
      const receive = yield* BotResults.make(target.environmentId);
      const provider = makeProviderThread(
        target.threadId,
        ProviderThreadId.make("provider"),
        DateTime.makeUnsafe(1),
      );
      yield* store.apply(
        providerThreadUpdatedEvent("pending", {
          ...provider,
          pendingBackgroundTasks: [
            { kind: "command", taskId: "build", awaited: true, runId: RunId.make("turn-1") },
          ],
        }),
      );
      yield* receive(yield* finish(1, "- x64: building\n- arm64: building"));
      yield* store.apply(
        providerThreadUpdatedEvent("pending-2", {
          ...provider,
          pendingBackgroundTasks: [
            { kind: "command", taskId: "build-2", awaited: true, runId: RunId.make("turn-2") },
          ],
        }),
      );
      yield* receive(
        yield* finish(2, "## Build matrix\n\n- x64: building\n- arm64: building", {
          createdBy: "user",
          creationSource: "web",
        }),
      );
      yield* store.apply(
        providerThreadUpdatedEvent("pending-3", {
          ...provider,
          pendingBackgroundTasks: [
            { kind: "command", taskId: "build-3", awaited: true, runId: RunId.make("turn-3") },
          ],
        }),
      );
      yield* receive(
        yield* finish(3, "1. Building x64\n2. Building arm64", {
          createdBy: "user",
          creationSource: "web",
        }),
      );
      assert.isEmpty(yield* results);
      yield* store.apply(providerThreadUpdatedEvent("idle", provider));
      for (const [offset, [kind, body]] of (
        [
          ["background_task", "- x64: running\n- arm64: running"],
          ["command", "## Progress\n\n1. Step one done\n2. Waiting for step two"],
          ["monitor", "Build still running."],
        ] as const
      ).entries()) {
        yield* receive(
          yield* finish(4 + offset, body, {
            creationSource: "server",
            notification: {
              source: { kind },
              outcome: "updated",
              sourceRunId: RunId.make("turn-1"),
              summary: "Still running",
            },
          }),
        );
      }
      assert.isEmpty(yield* results);
      yield* receive(
        yield* finish(7, "Should I cancel the slow build?", {
          creationSource: "server",
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            sourceRunId: RunId.make("turn-1"),
            summary: "Still running",
          },
        }),
      );
      const planNow = DateTime.makeUnsafe(8);
      const planRun = makeRun(target.threadId, RunId.make("turn-8"), planNow, { ordinal: 8 });
      yield* store.apply(
        messageUpdatedEvent(
          "prompt-8",
          makeMessage(target.threadId, planRun.userMessageId, planNow, {
            runId: planRun.id,
            role: "user",
            createdBy: "agent",
            creationSource: "server",
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              sourceRunId: RunId.make("turn-1"),
              summary: "Still running",
            },
          }),
        ),
      );
      yield* store.apply(
        turnItemUpdatedEvent(
          "plan-8",
          makeTurnItem(target.threadId, TurnItemId.make("plan-8"), planNow, {
            type: "proposed_plan",
            planId: PlanId.make("fallback"),
            markdown: "## Fallback plan",
            runId: planRun.id,
            streaming: false,
          }),
        ),
      );
      const planEvent = runEvent("done-8", "run.updated", planRun);
      yield* store.apply(planEvent);
      yield* receive(planEvent);
      assert.deepEqual((yield* results).map(({ body }) => body).sort(), [
        "## Fallback plan",
        "Should I cancel the slow build?",
      ]);
    }).pipe(Effect.provide(resultsLayer)),
);

it.effect(
  "prefers a later unphased assistant message over an earlier final_answer in the same run",
  () =>
    Effect.gen(function* () {
      const { store, receive, results } = yield* topicResults();
      const now = DateTime.makeUnsafe(1);
      const run = makeRun(target.threadId, RunId.make("turn-1"), now, { ordinal: 1 });
      yield* store.apply(
        messageUpdatedEvent(
          "prompt-1",
          makeMessage(target.threadId, run.userMessageId, now, {
            runId: run.id,
            role: "user",
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
      );
      const items = [
        { phase: "final_answer" as const, text: "Earlier mid-run summary." },
        { phase: undefined, text: "Actual final result after background timer." },
        { phase: "commentary" as const, text: "Internal commentary." },
        { phase: undefined, text: "OK" },
      ];
      for (const [index, entry] of items.entries()) {
        const id = "multi-" + index;
        yield* store.apply(
          turnItemUpdatedEvent(
            id,
            makeTurnItem(target.threadId, TurnItemId.make(id), now, {
              type: "assistant_message",
              runId: run.id,
              ordinal: index + 1,
              messageId: MessageId.make(id),
              ...(entry.phase ? { phase: entry.phase } : {}),
              text: entry.text,
              streaming: false,
            }),
          ),
        );
      }
      const done = runEvent("done-1", "run.updated", run);
      yield* store.apply(done);
      yield* receive(done);
      assert.deepEqual(
        (yield* results).map(({ body }) => body),
        ["Actual final result after background timer."],
      );
    }).pipe(Effect.provide(resultsLayer)),
);

it.effect("delivers an ack on a degraded reply card that still has selectionMode choices", () =>
  Effect.gen(function* () {
    const client = yield* WorkerdBotsClient;
    const { card } = yield* client.post(post);
    const degraded = { ...card, kind: "reply" as const };
    const sent: string[] = [];
    const delivery = yield* make((_target, text) =>
      Effect.sync(() => {
        sent.push(text);
      }),
    ).pipe(
      Effect.provideService(WorkerdBotsClient, {
        ...client,
        cards: () => Effect.succeed({ version: 1, cards: [degraded] }),
        answer: () => Effect.succeed({ version: 2, card: { ...degraded, status: "answered" } }),
      }),
    );
    const result = yield* delivery.answer({ cardId: card.id, answer: { action: "ack" } });
    assert.deepEqual(result.deliveredTo, target);
    assert.lengthOf(sent, 1);
    assert.include(sent[0]!, "Action: ack");
  }).pipe(Effect.provide(layer)),
);
