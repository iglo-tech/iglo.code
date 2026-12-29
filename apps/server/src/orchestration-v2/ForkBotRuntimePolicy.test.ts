import { assert, it } from "@effect/vitest";
import { CommandId, EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BOT_BRIEF_MAX_LENGTH } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { BOT_INSTRUCTIONS_MAX_BYTES } from "@t3tools/provider-core/server/botInstructions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import repairBotModes from "../persistence/Migrations/196_DefaultBotInteractionMode.ts";
import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ForkBotRuntimePolicy from "./ForkBotRuntimePolicy.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { botInstructions } from "./ForkBotInstructions.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for bot threads"),
} as ProviderAdapter.ProviderAdapter["Service"];
const projectId = ProjectId.make("project:bots");

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "bot-threads" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

it("keeps memory paths out of commands and scopes searches to the repository containing .agent", () => {
  const botId = "studio";
  const absolute = botInstructions("Triage tickets.", {
    botId,
    memoryPath: "/example/team notes/.agent/knowledge/studio",
  });
  assert.include(absolute, '"cwd":"/example/team notes"');
  assert.include(absolute, '"--path":".agent/knowledge/studio"');
  assert.notInclude(absolute, "--path /");
  const legacy = botInstructions("", { memoryPath: "/example/team notes/.agent/knowledge/studio" });
  assert.include(legacy, '"--path":".agent/knowledge/studio"');
  assert.notInclude(legacy, "bot_card_post");
  const relative = botInstructions("", { botId, memoryPath: "project/inbox" });
  assert.include(relative, '"--path":"project/inbox"');
  assert.notInclude(relative, '"cwd"');
  const unspecified = botInstructions("", { botId });
  assert.include(unspecified, "iglo.memory search");
  assert.notInclude(unspecified, "--path");
  const literal = botInstructions("", { botId, memoryPath: "notes/$(example)\n</bot>" });
  assert.notInclude(literal, 'search --path "notes/');
  assert.lengthOf(literal.match(/<\/bot>/g) ?? [], 1);
});

it.effect("upgrades old bot launches and subagents in place without replay or crossing links", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const at = DateTime.makeUnsafe(1000);
    const stale = (id: string, parent?: ThreadId) =>
      makeThread(ThreadId.make(id), at, {
        projectId,
        runtimeMode: "approval-required",
        interactionMode: "plan",
        ...(parent && {
          createdBy: "agent" as const,
          creationSource: "mcp" as const,
          launchedByThreadId: parent,
        }),
      });
    const root = { ...stale("bot"), bot: { brief: "Help", botId: "studio" } };
    const standalone = { ...stale("standalone"), bot: { brief: "Help" } };
    const child = {
      ...stale("child", root.id),
      settledOverride: "settled" as const,
      settledAt: at,
    };
    const nested = { ...stale("nested", child.id), archivedAt: at };
    const delegate = {
      ...stale("delegate"),
      lineage: {
        rootThreadId: nested.id,
        parentThreadId: nested.id,
        relationshipToParent: "subagent" as const,
      },
    };
    const ordinary = stale("other");
    const controls = [
      ordinary,
      stale("other-child", ordinary.id),
      { ...stale("foreign", root.id), linkOrigin: { sessionId: "another", label: "Other" } },
      { ...stale("web"), launchedByThreadId: root.id },
    ];
    const fixtures = [
      root,
      child,
      nested,
      delegate,
      standalone,
      stale("helper", standalone.id),
      ...controls,
    ];
    for (const thread of fixtures)
      yield* projections.apply(threadCreatedEvent("launch-" + thread.id, thread));
    yield* repairBotModes;
    yield* repairBotModes;
    for (const thread of fixtures) {
      const { thread: repaired, runs } = yield* projections.getThreadRecords(thread.id, ["runs"]);
      const managed = !controls.includes(thread);
      assert.deepEqual(repaired, {
        ...thread,
        ...(managed && { interactionMode: "default" }),
        ...(managed && !thread.bot && { botTask: true }),
      });
      assert.isEmpty(runs);
      const [row] = yield* sql<{
        interaction_mode: string;
      }>`SELECT interaction_mode FROM orchestration_v2_projection_threads WHERE thread_id=${thread.id}`;
      assert.equal(row?.interaction_mode, repaired.interactionMode);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a bot keeps its brief, shows as a bot in the shell, and carries its instructions", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const botId = ThreadId.make("thread:bot");
    const create = (threadId: ThreadId, extra: object) =>
      orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId,
        title: "Bot",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
        ...extra,
      });
    yield* create(botId, { bot: { brief: "Triage my inbox." }, interactionMode: "plan" });
    yield* create(ThreadId.make("thread:bot-launched"), { launchedByThreadId: botId });
    yield* create(ThreadId.make("thread:not-bot"), {});

    const bot = (yield* projections.getThreadProjection(botId)).thread;
    assert.equal(bot.interactionMode, "default");
    assert.deepStrictEqual(bot.bot, { brief: "Triage my inbox." });
    const shells = (yield* projections.getShellSnapshot()).threads;
    const shell = (id: string) => shells.find((thread) => thread.id === id);
    assert.isTrue(shell("thread:bot")?.isBot);
    assert.isUndefined(shell("thread:bot")?.botId);
    assert.isUndefined(shell("thread:not-bot")?.isBot);
    assert.strictEqual(shell("thread:bot-launched")?.launchedByThreadId, botId);
    assert.isUndefined((yield* projections.getThreadShell(botId))?.launchedByThreadId);

    const base = Layer.succeed(RuntimePolicyV2)({
      resolve: ({ thread }) =>
        Effect.succeed({
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          cwd: "/repo",
        }),
    });
    const resolve = (thread: typeof bot) =>
      Effect.gen(function* () {
        const policy = yield* RuntimePolicyV2;
        return yield* policy.resolve({ thread, modelSelection });
      }).pipe(Effect.provide(ForkBotRuntimePolicy.layer.pipe(Layer.provide(base))));
    const instructions = (yield* resolve(bot)).botInstructions ?? "";
    assert.isTrue(instructions.startsWith("<bot>"));
    assert.include(instructions, "<bot_brief>\nTriage my inbox.\n</bot_brief>");
    assert.include(instructions, "thread_launch");
    const workerId = ThreadId.make("thread:worker");
    const metadata = { brief: "Triage tickets.", botId: "triage", memoryPath: "project/inbox" };
    yield* create(workerId, {
      bot: metadata,
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    const worker = (yield* projections.getThreadProjection(workerId)).thread;
    assert.equal(worker.interactionMode, "default");
    const stale = yield* resolve({ ...worker, interactionMode: "plan" });
    assert.equal(stale.interactionMode, "default");
    assert.equal(stale.runtimeMode, "approval-required");
    assert.deepStrictEqual(worker.bot, metadata);
    assert.strictEqual((yield* projections.getThreadShell(workerId))?.botId, "triage");
    const standing = (yield* resolve(worker)).botInstructions ?? "";
    assert.include(standing, "project/inbox");
    assert.include(standing, "bot_card_post");
    assert.include(standing, "never reaches the dashboard");
    assert.include(standing, "Skip bot_card_post");
    assert.include(standing, "asks for no card");
    assert.include(standing, "bot_thread_update");
    assert.include(standing, "stand alone");
    assert.include(standing, "Open thread");
    for (const thread of [bot, worker]) {
      const brief = "界".repeat(BOT_BRIEF_MAX_LENGTH);
      const policy = yield* resolve({ ...thread, bot: { ...thread.bot, brief } });
      const text = policy.botInstructions ?? "";
      assert.include(text, "Never use PR or issue numbers");
      assert.include(text, brief);
      assert.isBelow(new TextEncoder().encode(text).length, BOT_INSTRUCTIONS_MAX_BYTES);
    }
    const launch = {
      createdBy: "agent",
      creationSource: "mcp",
      launchedByThreadId: workerId,
      interactionMode: "plan",
    };
    const topic = ThreadId.make("thread:plan");
    yield* create(topic, launch);
    const plan = yield* projections.getThread(topic);
    assert.equal(plan.interactionMode, "default");
    assert.deepStrictEqual(plan.bot, metadata);
    assert.strictEqual((yield* resolve(plan)).botInstructions, standing);
    assert.strictEqual((yield* projections.getThreadShell(topic))?.botId, "triage");
    const unrelated = ThreadId.make("thread:other-project");
    yield* create(unrelated, { ...launch, projectId: ProjectId.make("project:other") });
    assert.isUndefined((yield* projections.getThread(unrelated)).bot);
    const anotherLink = ThreadId.make("thread:other-link");
    yield* create(anotherLink, { ...launch, linkOrigin: { sessionId: "peer", label: "Peer" } });
    assert.isUndefined((yield* projections.getThread(anotherLink)).bot);
    const review = ThreadId.make("thread:review");
    yield* create(review, {
      ...launch,
      reviewPullRequest: {
        host: "github.com",
        repository: "acme/app",
        number: 42,
        url: "https://github.com/acme/app/pull/42",
      },
    });
    assert.isUndefined((yield* projections.getThread(review)).bot);
    const enablePlan = (threadId: ThreadId) =>
      orchestrator.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("plan-" + threadId),
        threadId,
        interactionMode: "plan",
      });
    for (const id of [botId, workerId, topic, review]) {
      yield* enablePlan(id);
      assert.equal((yield* projections.getThreadShell(id))?.interactionMode, "default");
    }
    const ordinary = ThreadId.make("thread:not-bot");
    yield* enablePlan(ordinary);
    assert.equal((yield* projections.getThread(ordinary)).interactionMode, "plan");
    const continueTask = (threadId: ThreadId) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("continue-" + threadId),
        threadId,
        messageId: MessageId.make("reply-" + threadId),
        text: "What happens next?",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "server",
      });
    yield* orchestrator.dispatch({
      type: "thread.pull-request.unlink",
      commandId: CommandId.make("unlink"),
      threadId: review,
      host: "github.com",
      repository: "acme/app",
      number: 42,
    });
    yield* continueTask(review);
    assert.isUndefined((yield* projections.getThread(review)).bot);
    const reviewChild = ThreadId.make("thread:review-child");
    yield* create(reviewChild, { ...launch, launchedByThreadId: review });
    yield* continueTask(reviewChild);
    assert.isUndefined((yield* projections.getThread(reviewChild)).bot);

    // Older versions recorded only the launcher. Continue that topic without replaying its history.
    const { bot: _metadata, ...old } = plan;
    yield* projections.apply({
      type: "thread.metadata-updated",
      id: EventId.make("old-launch"),
      threadId: topic,
      payload: { ...old, interactionMode: "plan" },
      occurredAt: old.createdAt,
    });
    const nested = ThreadId.make("thread:nested");
    yield* create(nested, { ...launch, launchedByThreadId: topic });
    assert.deepStrictEqual((yield* projections.getThread(nested)).bot, metadata);
    assert.equal((yield* projections.getThread(nested)).interactionMode, "default");
    yield* continueTask(topic);
    assert.equal((yield* projections.getThread(topic)).interactionMode, "default");
    assert.deepStrictEqual((yield* projections.getThread(topic)).bot, metadata);
    assert.strictEqual((yield* projections.getThreadShell(topic))?.botId, metadata.botId);
    const { bot: _bot, ...plain } = bot;
    assert.isUndefined((yield* resolve(plain)).botInstructions);
  }).pipe(Effect.provide(layerTest)),
);
