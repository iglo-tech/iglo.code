import { assert, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { bot, layer, target } from "../../../../testkit/Bots.ts";
import { makeMcpTestBaseLayer } from "../../../../testkit/McpToolkitSupport.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../../../testkit/PersistenceFixtures.ts";
import * as BotCompletionGuard from "../../../bots/BotCompletionGuard.ts";
import { WorkerdBotsClient } from "../../../bots/WorkerdBotsClient.ts";
import { ProjectionStoreV2 } from "../../../orchestration-v2/ProjectionStore.ts";
import { McpInvocationContext } from "../../McpInvocationContext.ts";
import { HandlersLayer } from "../../McpToolAccess.ts";
import { layer as handlers, operations } from "./handlers.ts";
import { BotsToolkit } from "./tools.ts";

it.effect("uses the authorized worker and active run when the agent omits botId", () =>
  Effect.gen(function* () {
    const now = DateTime.makeUnsafe(0);
    const thread = makeThread(target.threadId, now, { bot: { botId: bot.id, brief: "Help" } });
    const run = makeRun(thread.id, RunId.make("active"), now, {
      status: "running",
      completedAt: null,
    });
    const store = yield* ProjectionStoreV2;
    yield* store.apply(threadCreatedEvent("bot", thread));
    yield* store.apply(runEvent("start", "run.created", run));
    const client = yield* WorkerdBotsClient;
    const guard = yield* BotCompletionGuard.make(
      () => Effect.succeed(idle),
      () => Effect.succeed(["Approve the budget"]),
      () => Effect.succeed(accepted),
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* BotsToolkit.pipe(Effect.provide(HandlersLayer.layer(handlers)));
      yield* toolkit
        .handle("bot_card_post", { title: "Budget", kind: "done", body: "Approved." })
        .pipe(Stream.unwrap, Stream.runDrain);
      const listed = yield* client.threads(bot.id, "all", [run.id]);
      assert.equal(listed.threads[0]?.runReportVersion, listed.version);
      yield* toolkit
        .handle("bot_thread_update", { status: "closed" })
        .pipe(Stream.unwrap, Stream.runDrain);
      const closed = yield* client.threads(bot.id, "closed", [run.id]);
      assert.equal(closed.threads[0]?.runReportVersion, closed.version);
      const other = yield* client.threads(bot.id, "all", [RunId.make("queued")]);
      assert.equal(other.threads[0]?.runReportVersion, 0);
    }).pipe(
      Effect.provideService(BotCompletionGuard.BotCompletionGuard, guard),
      Effect.provideService(McpInvocationContext, {
        environmentId: target.environmentId,
        requestNamespace: "provider:bot",
        thread: {
          threadId: thread.id,
          providerSessionId: "provider:bot",
          providerInstanceId: thread.providerInstanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"] as const),
        issuedAt: 0,
      }),
    );
  }).pipe(Effect.provide(Layer.merge(layer, makeMcpTestBaseLayer({ name: "bot-card-post" })))),
);

const idle = { jobPending: false, latestUserMessageAt: DateTime.makeUnsafe(1) };
const done = {
  kind: "done",
  title: "Fixed",
  body: "Added the health check and verified it.",
} as const;
const accepted =
  '{"verdict":"done","suggestedKind":"reply","reason":"Verified the requested change."}';
it.effect(
  "deduplicates caller cards, preserves summaries and checks external escalation ownership",
  () =>
    Effect.gen(function* () {
      const client = yield* WorkerdBotsClient;
      const guard = yield* BotCompletionGuard.make(
        () => Effect.succeed(idle),
        () => Effect.succeed(["Add a health check"]),
        () => Effect.succeed(accepted),
      );
      const worker = operations(client, guard, target, "Task", bot.id);
      const input = { kind: "blocker", title: "Help", body: "Blocked", dedupeKey: "one" } as const;
      const option = { kind: "option", id: "pilot", label: "Start a pilot" } as const;
      const point = { kind: "point", id: "timing", label: "Takes two days" } as const;
      const error = yield* Effect.flip(worker.post({ ...input, items: [point, option] }));
      assert.notProperty(error, "status");
      assert.match(error.message, /option.*description.*body/i);
      assert.isEmpty((yield* client.threads(bot.id)).threads);
      const { card } = yield* worker.post(input);
      assert.equal((yield* worker.post({ ...input, title: "Updated" })).card.id, card.id);
      yield* worker.update({ summary: "Waiting." });
      yield* Effect.flip(worker.update({ status: "closed" }));
      const other = operations(
        client,
        guard,
        { ...target, threadId: ThreadId.make("other") },
        "External",
      );
      yield* Effect.flip(other.resolve({ cardId: card.id, status: "dismissed" }));
      assert.equal(
        (yield* worker.resolve({ cardId: card.id, status: "answered" })).card.status,
        "answered",
      );
      const external = yield* other.post({
        ...input,
        botId: bot.id,
        items: [point],
        selectionMode: "none",
      });
      yield* Effect.flip(worker.update({ status: "closed" }));
      yield* worker.post(done);
      const closed = yield* worker.update({ status: "closed" });
      assert.equal(closed.thread.summary, "Waiting.");
      yield* worker.update({ summary: "Checking a follow-up." });
      const [updated] = (yield* client.threads(bot.id, "closed")).threads;
      assert.equal(updated?.summary, "Checking a follow-up.");
      assert.equal(updated?.lastReportVersion, closed.version);
      assert.deepEqual(
        (yield* client.threads(bot.id)).threads.map((t) => t.threadId),
        ["other"],
      );
      assert.deepEqual(external.card.items, [point]);
      assert.equal(external.card.threadId, "other");
      assert.equal(
        (yield* other.resolve({ cardId: external.card.id, status: "dismissed" })).card.status,
        "dismissed",
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "blocks completion and closure during work and requires a report for the latest request",
  () =>
    Effect.gen(function* () {
      const client = yield* WorkerdBotsClient;
      let calls = 0;
      let state: BotCompletionGuard.State = idle;
      const guard = yield* BotCompletionGuard.make(
        () => Effect.succeed(state),
        () => Effect.succeed(["Add a health check"]),
        () => {
          calls++;
          return Effect.succeed(accepted);
        },
      );
      const worker = operations(client, guard, target, "Worker", bot.id);
      const close = worker.update({ status: "closed" });
      yield* Effect.flip(close);
      for (const kind of ["reply", "done"] as const) {
        for (const choices of [
          { selectionMode: "single" },
          { selectionMode: "multi" },
          { items: [{ kind: "option", id: "a", label: "One" }] },
        ] as const) {
          const error = yield* Effect.flip(worker.post({ ...done, kind, ...choices }));
          assert.match(error.message, /decision.*question/);
          assert.notProperty(error, "status");
        }
      }
      assert.equal(calls, 0);
      const first = yield* worker.post(done);
      assert.equal(first.card.kind, "done");
      assert.equal(first.card.selectionMode, "none");
      for (const work of [
        { jobPending: true },
        { runningSubagentCount: 1 },
        { pendingBackgroundTasks: [{ taskId: "a", kind: "command", awaited: true }] },
      ] as const) {
        state = { ...idle, ...work };
        yield* Effect.flip(worker.post(done));
        yield* Effect.flip(close);
      }
      state = idle;
      for (const kind of ["question", "decision", "blocker", "reply"] as const) {
        const { card } = yield* worker.post({ ...done, kind, dedupeKey: "pending" });
        yield* Effect.flip(close);
        yield* client.setStatus({ cardId: card.id, status: "later" });
        yield* Effect.flip(close);
        if (kind !== "reply") yield* Effect.flip(worker.post({ ...done, dedupeKey: "different" }));
      }
      assert.equal(calls, 1);
      yield* worker.post({ ...done, kind: "blocker", dedupeKey: "pending" });
      const replacement = yield* worker.post({ ...done, dedupeKey: "pending" });
      assert.isFalse(replacement.created);
      assert.equal((yield* close).thread.status, "closed");
      state = { ...idle, latestUserMessageAt: DateTime.makeUnsafe(2) };
      yield* client.answer({ cardId: first.card.id, answer: { action: "ack" } });
      yield* Effect.flip(close);
      yield* worker.post({ ...done, kind: "reply" });
      assert.equal((yield* client.threads(bot.id)).threads[0]?.status, "active");
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "dismisses open automatic result replies on explicit reply/done posts and allows closing",
  () =>
    Effect.gen(function* () {
      const client = yield* WorkerdBotsClient;
      const guard = yield* BotCompletionGuard.make(
        () => Effect.succeed(idle),
        () => Effect.succeed(["Add a health check"]),
        () => Effect.succeed(accepted),
      );
      const worker = operations(client, guard, target, "Worker", bot.id);
      const postAuto = (run: string, body: string) =>
        client.post({
          ...target,
          botId: bot.id,
          kind: "reply",
          title: "Worker",
          body,
          automaticResult: true,
          selectionMode: "none",
          dedupeKey: "result:" + run,
        });
      const { card: auto1 } = yield* postAuto("run-1", "First automatic summary.");
      const { card: auto2 } = yield* postAuto("run-2", "Need anything else?");
      const { card: snoozedAuto } = yield* postAuto("run-3", "Snoozed automatic summary.");
      yield* client.setStatus({ cardId: snoozedAuto.id, status: "later" });
      // Cannot close without an accepted done card even when only automatic replies exist.
      yield* Effect.flip(worker.update({ status: "closed" }));
      // Explicit reply dismisses open automatic result:* cards, leaving snoozed ones untouched.
      const { card: explicitReply } = yield* worker.post({
        kind: "reply",
        title: "Progress",
        body: "Explicit reply from worker.",
      });
      assert.equal((yield* client.getCard(auto1.id)).status, "dismissed");
      assert.equal((yield* client.getCard(auto2.id)).status, "dismissed");
      assert.equal((yield* client.getCard(snoozedAuto.id)).status, "later");
      assert.equal((yield* client.getCard(explicitReply.id)).status, "open");
      // Explicit done dismisses any new open automatic result:* cards.
      const { card: auto4 } = yield* postAuto("run-4", "Another automatic summary.");
      yield* worker.post(done);
      assert.equal((yield* client.getCard(auto4.id)).status, "dismissed");
      // Explicit open reply and snoozed automatic reply still block closing.
      yield* Effect.flip(worker.update({ status: "closed" }));
      yield* client.setStatus({ cardId: explicitReply.id, status: "dismissed" });
      yield* Effect.flip(worker.update({ status: "closed" }));
      yield* client.setStatus({ cardId: snoozedAuto.id, status: "dismissed" });
      // Even a racing open automatic result:* card does not block closing once done is verified.
      const { card: racingAuto } = yield* postAuto("run-5", "Late automatic summary.");
      assert.equal((yield* client.getCard(racingAuto.id)).status, "open");
      assert.equal((yield* worker.update({ status: "closed" })).thread.status, "closed");
    }).pipe(Effect.provide(layer)),
);
