import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  IDLE_COMPACTION_TEXT,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Fiber from "effect/Fiber";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import {
  idleCompactionWindow,
  isStaleReturnCompaction,
  type IdleCompactionRecords,
} from "./IdleCompaction.ts";
import * as IdleCompactionService from "./IdleCompactionService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ForkContextRotationService from "./ForkContextRotationService.ts";

const NOW_MS = Date.parse("2026-10-19T12:00:00.000Z");
const MINUTE_MS = 60_000;
const at = (offset = 0) => DateTime.makeUnsafe(NOW_MS + offset);
const threadId = ThreadId.make("idle-thread");
const runId = RunId.make("run-1");
const instanceId = ProviderInstanceId.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread");
const modelSelection = { instanceId, model: "claude-opus-5-5" };

function scheduledTaskLookupLayer(tasks: ReadonlyMap<ScheduledTaskId, ScheduledTask>) {
  const unsupported = () => Effect.die("Unexpected ScheduledTaskService call in IdleCompaction");
  return Layer.succeed(
    ScheduledTaskService.ScheduledTaskService,
    ScheduledTaskService.ScheduledTaskService.of({
      list: () => Effect.succeed({ tasks: [...tasks.values()] }),
      find: (id) => Effect.succeed(tasks.get(id) ?? null),
      findSettled: (id) => Effect.succeed(tasks.get(id) ?? null),
      subscribeList: () => Stream.empty,
      upsert: unsupported,
      setEnabled: unsupported,
      delete: unsupported,
      deleteForThread: unsupported,
      moveThreadTasks: unsupported,
      runNow: unsupported,
      rotateWebhookToken: unsupported,
      listWebhookDeliveries: unsupported,
      getWebhookDelivery: unsupported,
      triggerWebhook: unsupported,
    }),
  );
}

function records(
  usage: {
    readonly usedTokens?: number;
    readonly cacheExpiresInMs?: number;
    readonly maxTokens?: number;
    readonly driver?: string;
  } = {},
): { -readonly [Key in keyof IdleCompactionRecords]: IdleCompactionRecords[Key] } {
  const instanceId = ProviderInstanceId.make(usage.driver ?? "claudeAgent");
  const modelSelection = {
    instanceId,
    model: usage.driver === "codex" ? "gpt-5" : "claude-opus-5-6",
  };
  const messageId = MessageId.make("message-1");
  const nodeId = NodeId.make("root-node");
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Idle thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at(-MINUTE_MS),
      updatedAt: at(),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: at(),
      deletedAt: null,
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: null,
        status: "completed",
        requestedAt: at(-MINUTE_MS),
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: "Explain this code",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make(instanceId),
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: nodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: at(-MINUTE_MS),
        updatedAt: at(),
      },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("provider-turn-1"),
        providerThreadId,
        nodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        tokenUsage: {
          usedTokens: usage.usedTokens ?? 250_000,
          ...(usage.maxTokens === undefined ? {} : { maxTokens: usage.maxTokens }),
          ...(usage.cacheExpiresInMs === undefined
            ? {}
            : { promptCacheExpiresAt: DateTime.formatIso(at(usage.cacheExpiresInMs)) }),
          updatedAt: DateTime.formatIso(at()),
        },
      },
    ],
    runtimeRequests: [],
    turnItems: [],
    contextTransfers: [],
  };
}

const settleStartupRearm = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, {
  discard: true,
});

function seedEventsFromRecords(
  data: IdleCompactionRecords,
  prefix: string,
): Array<OrchestrationV2DomainEvent> {
  const occurredAt = at();
  return [
    {
      id: EventId.make(`${prefix}:thread`),
      type: "thread.created",
      threadId: data.thread.id,
      occurredAt,
      payload: data.thread,
    },
    ...data.providerThreads.map((providerThread, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:provider-thread:${index}`),
      type: "provider-thread.updated",
      threadId: data.thread.id,
      occurredAt,
      payload: providerThread,
    })),
    ...data.messages.map((message, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:message:${index}`),
      type: "message.updated",
      threadId: data.thread.id,
      occurredAt,
      payload: message,
    })),
    ...data.runs.map((run, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:run:${index}`),
      type: "run.created",
      threadId: data.thread.id,
      runId: run.id,
      occurredAt,
      payload: run,
    })),
    ...data.providerTurns.map((turn, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:turn:${index}`),
      type: "provider-turn.updated",
      threadId: data.thread.id,
      occurredAt,
      payload: turn,
    })),
    ...data.turnItems.map((item, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:item:${index}`),
      type: "turn-item.updated",
      threadId: data.thread.id,
      occurredAt,
      payload: item,
    })),
  ];
}

function compactionDispatchLayer(...drivers: ReadonlyArray<string>) {
  const settings = {
    idleCompaction: "beforeCacheExpires",
    backgroundCompactionEnabled: true,
    providerInstances: Object.fromEntries(
      drivers.map((driver) => [
        ProviderInstanceId.make(driver),
        { driver: ProviderDriverKind.make(driver), enabled: true, config: {} },
      ]),
    ),
  } as const;
  const adapters = drivers.map((driver) => ({
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("no provider session expected"),
  })) as unknown as Parameters<typeof ProviderAdapterRegistry.layerFromAdapters>[0];
  return Layer.mergeAll(
    ProviderReplayHarness.layerWithRegistry(
      { name: "compaction-dispatch" },
      ProviderAdapterRegistry.layerFromAdapters(adapters),
      { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false, settings },
    ),
    ServerSettings.layerTest(settings),
    IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
  );
}

/** A conversation on another provider, then a fresh-session schedule run on Claude. */
function scheduledFreshRunAfterConversation(
  usage: Parameters<typeof records>[0],
): IdleCompactionRecords {
  const data = records(usage);
  const conversationId = ProviderThreadId.make("conversation-provider-thread");
  const codex = ProviderInstanceId.make("codex");
  const messageId = MessageId.make("message-2");
  const scheduledTaskId = ScheduledTaskId.make("task-1");
  const conversation = data.runs[0]!;
  const session = data.providerThreads[0]!;
  const scheduledRun = {
    ...conversation,
    id: RunId.make("run-2"),
    ordinal: 2,
    userMessageId: messageId,
    freshContext: true,
  };
  return {
    ...data,
    runs: [
      { ...conversation, providerInstanceId: codex, providerThreadId: conversationId },
      scheduledRun,
    ],
    messages: [
      ...data.messages,
      { ...data.messages[0]!, id: messageId, runId: scheduledRun.id, scheduledTaskId },
    ],
    providerThreads: [
      {
        ...session,
        id: conversationId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: codex,
        ownerNodeId: null,
      },
      { ...session, ownerNodeId: null, firstRunOrdinal: 2, lastRunOrdinal: 2 },
    ],
    turnItems: [
      {
        id: TurnItemId.make("item-1"),
        type: "user_message",
        threadId,
        runId: scheduledRun.id,
        nodeId: scheduledRun.rootNodeId,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: at(-MINUTE_MS),
        completedAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
        createdBy: "agent",
        creationSource: "server",
        messageId,
        scheduledTaskId,
        inputIntent: "turn_start",
        text: "Check the build",
        attachments: [],
      },
    ],
  };
}

function makeIdleCompactionRuntime(input: {
  readonly settings: Partial<Parameters<typeof ServerSettings.layerTest>[0]>;
  readonly tasks?: ReadonlyMap<ScheduledTaskId, ScheduledTask>;
  readonly onHistoryRead?: () => void;
  readonly onDispatch?: (commandId: CommandId) => void;
}) {
  const databaseLayer = SqlitePersistence.layerMemory;
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "idle-compaction" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer,
      runEffectWorker: false,
      settings: input.settings,
    },
  );
  const layerProjectionStore =
    input.onHistoryRead === undefined
      ? Layer.empty
      : Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.gen(function* () {
            const store = yield* ProjectionStore.ProjectionStoreV2;
            return ProjectionStore.ProjectionStoreV2.of({
              ...store,
              getThreadRecords: (targetThreadId, fields, options) => {
                input.onHistoryRead?.();
                return store.getThreadRecords(targetThreadId, fields, options);
              },
            });
          }),
        ).pipe(Layer.provide(baseRuntime));
  const layerOrchestrator =
    input.onDispatch === undefined
      ? Layer.empty
      : Layer.effect(
          Orchestrator.OrchestratorV2,
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            return Orchestrator.OrchestratorV2.of({
              ...orchestrator,
              dispatch: (command) =>
                Effect.sync(() => {
                  input.onDispatch?.(command.commandId);
                  return { sequence: 1, storedEvents: [] };
                }),
            });
          }),
        ).pipe(Layer.provide(baseRuntime));
  return Layer.mergeAll(
    baseRuntime,
    ServerSettings.layerTest(input.settings),
    scheduledTaskLookupLayer(input.tasks ?? new Map()),
    layerProjectionStore,
    layerOrchestrator,
  );
}

describe("idleCompactionWindow", () => {
  it("skips small contexts, unknown expiry, providers without compaction, switched threads or models, compactions, and side chats", () => {
    const cache = { cacheExpiresInMs: 60 * MINUTE_MS };
    expect(idleCompactionWindow(records({ ...cache, usedTokens: 199_999 }), NOW_MS)).toBeNull();
    expect(idleCompactionWindow(records(), NOW_MS)).toBeNull();
    // Any provider that reports a cache expiry and can compact qualifies, not only Claude.
    const codex = records(cache);
    codex.providerThreads = [
      { ...codex.providerThreads[0]!, driver: ProviderDriverKind.make("codex") },
    ];
    expect(idleCompactionWindow(codex, NOW_MS)?.runId).toBe(runId);
    const fx = records(cache);
    fx.providerThreads = [{ ...fx.providerThreads[0]!, driver: ProviderDriverKind.make("fx") }];
    expect(idleCompactionWindow(fx, NOW_MS)).toBeNull();
    const switched = records(cache);
    switched.thread = { ...switched.thread, providerInstanceId: ProviderInstanceId.make("codex") };
    expect(idleCompactionWindow(switched, NOW_MS)).toBeNull();
    const remodeled = records(cache);
    remodeled.thread = {
      ...remodeled.thread,
      modelSelection: { ...remodeled.thread.modelSelection, model: "claude-haiku-4-5" },
    };
    expect(idleCompactionWindow(remodeled, NOW_MS)).toBeNull();
    const compacted = records(cache);
    compacted.messages = [{ ...compacted.messages[0]!, text: "/compact" }];
    expect(idleCompactionWindow(compacted, NOW_MS)).toBeNull();
    const steered = records(cache);
    steered.runs = [
      ...steered.runs,
      {
        ...steered.runs[0]!,
        id: RunId.make("run-2"),
        ordinal: 2,
        userMessageId: MessageId.make("message-2"),
        status: "cancelled",
        startedAt: null,
      },
    ];
    expect(idleCompactionWindow(steered, NOW_MS)?.runId).toBe(runId);
    // A turn Claude itself reported as cancelled did run, so it stays the latest.
    steered.runs = steered.runs.map((run) => ({ ...run, startedAt: at(-MINUTE_MS) }));
    expect(idleCompactionWindow(steered, NOW_MS)).toBeNull();
    const archived = records(cache);
    archived.thread = { ...archived.thread, archivedAt: at() };
    expect(idleCompactionWindow(archived, NOW_MS)).toBeNull();
    const sideChat = records(cache);
    expect(idleCompactionWindow(sideChat, NOW_MS)).not.toBeNull();
    sideChat.thread = {
      ...sideChat.thread,
      lineage: { ...sideChat.thread.lineage, relationshipToParent: "fork", sideChat: true },
    };
    expect(idleCompactionWindow(sideChat, NOW_MS)).toBeNull();
  });
});

describe("IdleCompactionService", () => {
  it.effect.each([
    { mode: "onReturn", reads: 0 },
    { mode: "beforeCacheExpires", reads: 1 },
    { mode: "beforeCacheExpires", override: "off", reads: 0 },
    { mode: "beforeCacheExpires", projectDisabled: true, reads: 0 },
    { mode: "beforeCacheExpires", driver: "codex", instance: "codex", reads: 1 },
    { mode: "beforeCacheExpires", driver: "fx", instance: "fx", reads: 0 },
    { mode: "beforeCacheExpires", unconfigured: true, reads: 1 },
  ] as const)(
    "loads history only for eligible idle compaction: $mode/$override/$projectDisabled/$instance/$unconfigured",
    (scenario) => {
      const test = {
        override: "default",
        projectDisabled: false,
        ...scenario,
      } as const;
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const selectedInstance = ProviderInstanceId.make(
          "instance" in test ? test.instance : "claudeAgent",
        );
        const driver = ProviderDriverKind.make("driver" in test ? test.driver : "claudeAgent");
        const base = records({ cacheExpiresInMs: 2 * MINUTE_MS });
        const data: IdleCompactionRecords = {
          ...base,
          thread: {
            ...base.thread,
            providerInstanceId: selectedInstance,
            modelSelection: { ...base.thread.modelSelection, instanceId: selectedInstance },
          },
          runs: base.runs.map((run) => ({
            ...run,
            providerInstanceId: selectedInstance,
            modelSelection: { ...run.modelSelection, instanceId: selectedInstance },
          })),
          providerThreads: base.providerThreads.map((thread) => ({
            ...thread,
            driver,
            providerInstanceId: selectedInstance,
          })),
        };
        let historyReads = 0;
        let dispatches = 0;
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "IdleCompactionService.compactWhenDue") {
                Deferred.doneUnsafe(done, Effect.void);
              }
            };
            return span;
          },
        });
        const runtimeLayer = makeIdleCompactionRuntime({
          settings: {
            idleCompaction: test.mode,
            providerInstances:
              "unconfigured" in test
                ? {}
                : {
                    [selectedInstance]: {
                      driver,
                      enabled: true,
                      config: { idleCompaction: test.override },
                    },
                  },
            projectSettingsOverrides: test.projectDisabled
              ? {
                  [data.thread.projectId]: {
                    providerInstances: { [selectedInstance]: { enabled: false } },
                  },
                }
              : {},
          },
          onHistoryRead: () => {
            historyReads++;
          },
          onDispatch: () => {
            dispatches++;
          },
        });
        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          // iglo.code: start before seeding so the startup re-arm scan finds an empty store.
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* settleStartupRearm;
          yield* sink.write({ events: seedEventsFromRecords(data, "eligible") });
          yield* Effect.yieldNow;
          yield* sink.write({
            events: [
              {
                id: EventId.make("idle-completed"),
                type: "run.updated",
                threadId,
                runId,
                occurredAt: at(),
                payload: data.runs[0]!,
              },
            ],
          });
          yield* Deferred.await(done);
        }).pipe(Effect.provide(runtimeLayer), Effect.withTracer(tracer));
        expect(historyReads).toBe(test.reads);
        expect(dispatches).toBe(test.reads);
      });
    },
  );

  it.effect.each([
    { driver: "codex", model: "gpt-6.3-astra", authType: "chatgpt", compactsAtMinute: 58 },
    { driver: "codex", model: "gpt-6.3-astra", authType: "apiKey", compactsAtMinute: 28 },
    { driver: "opencode", model: "opencode-go/deepseek-v4.1-flash", compactsAtMinute: 58 },
    // Estimated at five minutes, which is too short to spend a request on.
    { driver: "pi", model: "claude-opus-5-5", compactsAtMinute: null },
    // Claude reports its expiry, so a sample without one stays unknown.
    { driver: "claudeAgent", model: "claude-opus-5-6", compactsAtMinute: null },
  ] as const)(
    "compacts an idle $driver thread without a reported expiry at minute $compactsAtMinute",
    (test) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const base = records({ driver: test.driver });
        const attemptId = RunAttemptId.make("attempt-1");
        const nativeThreadRef = {
          driver: ProviderDriverKind.make(test.driver),
          nativeId: "native-thread",
          strength: "strong" as const,
        };
        const selection = { ...base.thread.modelSelection, model: test.model };
        const run = { ...base.runs[0]!, modelSelection: selection, activeAttemptId: attemptId };
        const turn = { ...base.providerTurns[0]!, runAttemptId: attemptId, nativeThreadRef };
        const data: IdleCompactionRecords = {
          ...base,
          thread: { ...base.thread, modelSelection: selection },
          runs: [run],
          providerThreads: [{ ...base.providerThreads[0]!, nativeThreadRef }],
          providerTurns: [turn],
        };
        const layerProviders = Layer.effect(
          ProviderRegistry.ProviderRegistry,
          Effect.map(ProviderRegistry.ProviderRegistry, (empty) =>
            ProviderRegistry.ProviderRegistry.of({
              ...empty,
              getProviders: Effect.succeed([
                {
                  instanceId: run.providerInstanceId,
                  driver: nativeThreadRef.driver,
                  enabled: true,
                  installed: true,
                  version: "1",
                  status: "ready",
                  auth: {
                    status: "authenticated",
                    type: "authType" in test ? test.authType : undefined,
                  },
                  checkedAt: DateTime.formatIso(at()),
                  models: [],
                  slashCommands: [],
                  skills: [],
                },
              ]),
            }),
          ),
        ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "IdleCompactionService.compactWhenDue")
                Deferred.doneUnsafe(done, Effect.void);
            };
            return span;
          },
        });
        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const store = yield* ProjectionStore.ProjectionStoreV2;
          yield* sink.write({
            events: [
              ...seedEventsFromRecords(data, "estimate"),
              {
                id: EventId.make("estimate:attempt"),
                type: "run-attempt.created",
                threadId,
                runId,
                occurredAt: at(),
                payload: {
                  id: attemptId,
                  runId,
                  attemptOrdinal: 1,
                  rootNodeId: turn.nodeId,
                  providerInstanceId: run.providerInstanceId,
                  providerThreadId,
                  providerTurnId: turn.id,
                  reason: "initial",
                  status: "completed",
                  startedAt: at(-MINUTE_MS),
                  completedAt: at(),
                },
              },
            ],
          });
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          const runCount = Effect.map(
            store.getThreadProjection(threadId),
            ({ runs }) => runs.length,
          );
          yield* settleStartupRearm;
          yield* TestClock.adjust(((test.compactsAtMinute ?? 58) - 1) * MINUTE_MS);
          expect(yield* runCount).toBe(1);
          yield* TestClock.adjust(2 * MINUTE_MS);
          yield* Deferred.await(done);
          expect(yield* runCount).toBe(test.compactsAtMinute === null ? 1 : 2);
        }).pipe(
          Effect.scoped,
          Effect.withTracer(tracer),
          Effect.provide(
            Layer.mergeAll(
              compactionDispatchLayer(test.driver),
              scheduledTaskLookupLayer(new Map()),
            ).pipe(Layer.provideMerge(layerProviders)),
          ),
        );
      }),
  );

  it.effect("keeps the latest run's compaction when an earlier run reports completed again", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const base = records({ cacheExpiresInMs: 10 * MINUTE_MS });
      const laterRunId = RunId.make("run-2");
      const laterMessageId = MessageId.make("message-2");
      const earlierRun = base.runs[0]!;
      const laterRun = {
        ...earlierRun,
        id: laterRunId,
        ordinal: 2,
        userMessageId: laterMessageId,
      };
      const cancelledRun = {
        ...earlierRun,
        id: RunId.make("run-3"),
        ordinal: 3,
        userMessageId: MessageId.make("message-3"),
        status: "cancelled" as const,
        startedAt: null,
      };
      const data: IdleCompactionRecords = {
        ...base,
        runs: [earlierRun, laterRun, cancelledRun],
        messages: [
          ...base.messages,
          { ...base.messages[0]!, id: laterMessageId, runId: laterRunId, text: "Keep going" },
        ],
        providerThreads: [{ ...base.providerThreads[0]!, lastRunOrdinal: 2 }],
      };
      const dispatched: Array<string> = [];
      const dispatchedSignal = yield* Deferred.make<void>();
      const runtimeLayer = makeIdleCompactionRuntime({
        settings: { idleCompaction: "beforeCacheExpires" },
        onDispatch: (commandId) => {
          dispatched.push(commandId);
          Deferred.doneUnsafe(dispatchedSignal, Effect.void);
        },
      });
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        // iglo.code: start before seeding so the startup re-arm scan finds an empty store.
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* settleStartupRearm;
        yield* sink.write({ events: seedEventsFromRecords(data, "retarget") });
        yield* Effect.yieldNow;
        // Run 2 is already completed in storage; emit only run 1's late completion so dispatch
        // proves IdleCompactionService retargeted from run 1 to run 2.
        yield* sink.write({
          events: [
            {
              id: EventId.make(`completed-${earlierRun.id}`),
              type: "run.updated",
              threadId,
              runId: earlierRun.id,
              occurredAt: at(),
              payload: earlierRun,
            },
          ],
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* TestClock.adjust(9 * MINUTE_MS);
        yield* Deferred.await(dispatchedSignal);
      }).pipe(Effect.provide(runtimeLayer));
      expect(dispatched).toEqual(["server:idle-compact:idle-thread:run-2"]);
    }),
  );

  it.effect("waits for a background copy still being prepared for the same provider thread", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const data = records({ cacheExpiresInMs: 2 * MINUTE_MS });
      const dispatched: Array<string> = [];
      const runtimeLayer = makeIdleCompactionRuntime({
        settings: { idleCompaction: "beforeCacheExpires", backgroundCompactionEnabled: true },
        onDispatch: (commandId) => {
          dispatched.push(commandId);
        },
      });
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
        yield* sink.write({ events: seedEventsFromRecords(data, "preparing") });
        const start = { appThreadId: threadId, providerThreadId };
        expect(yield* compactions.reserve(start)).toBe(true);
        expect(
          yield* compactions.begin(start, {
            ...start,
            providerSessionId: ProviderSessionId.make("provider-session"),
            providerInstanceId: instanceId,
            sourceNativeThreadId: "native-thread",
            modelSelection,
            requiresUnpinnedHead: true,
            usedTokensAtCut: 250_000,
          }),
        ).toBe(true);
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* Effect.yieldNow;
        // The idle window is already open, so main dispatches `/compact` at once.
        yield* sink.write({
          events: [
            {
              id: EventId.make("preparing-completed"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at(),
              payload: data.runs[0]!,
            },
          ],
        });
        for (let index = 0; index < 50; index++) yield* Effect.yieldNow;
        // A foreground compaction now would duplicate the copy and discard it when it lands.
        expect(dispatched).toEqual([]);
        // The copy failed, so the idle timer falls back to a plain `/compact`, once.
        yield* compactions.dropWhere(() => true);
        for (let index = 0; index < 50; index++) yield* Effect.yieldNow;
      }).pipe(Effect.provide(runtimeLayer));
      expect(dispatched).toEqual([`server:idle-compact:${threadId}:${runId}`]);
    }),
  );

  it.effect.each([
    { label: "after the cache expires", nextRunInMs: 2 * 60 * MINUTE_MS, dispatches: 1 },
    { label: "while the cache is warm", nextRunInMs: 30 * MINUTE_MS, dispatches: 0 },
    {
      label: "after expiry, but another task continues the thread while the cache is warm",
      nextRunInMs: 6 * 60 * MINUTE_MS,
      otherTaskNextRunInMs: 30 * MINUTE_MS,
      dispatches: 0,
    },
    {
      label: "after expiry and the completed one-time task has no next run",
      nextRunInMs: 60 * MINUTE_MS,
      once: "retained",
      otherTaskNextRunInMs: 6 * 60 * MINUTE_MS,
      dispatches: 1,
    },
    {
      label: "after expiry and the completed one-time task was removed",
      nextRunInMs: 60 * MINUTE_MS,
      once: "removed",
      otherTaskNextRunInMs: 6 * 60 * MINUTE_MS,
      dispatches: 1,
    },
    {
      label: "unknown because a webhook starts it, though another task runs after expiry",
      nextRunInMs: 60 * MINUTE_MS,
      webhook: true,
      otherTaskNextRunInMs: 6 * 60 * MINUTE_MS,
      dispatches: 0,
    },
    {
      label: "absent after the only one-time task finishes",
      nextRunInMs: 60 * MINUTE_MS,
      once: "removed",
      dispatches: 0,
    },
    {
      label: "after expiry, but its checkpoint is still capturing",
      nextRunInMs: 2 * 60 * MINUTE_MS,
      capturing: true,
      dispatches: 0,
    },
    {
      label: "after expiry, and its capture committed before the effect settled",
      nextRunInMs: 2 * 60 * MINUTE_MS,
      capturing: true,
      captured: true,
      dispatches: 1,
    },
    {
      label: "in a fresh session",
      nextRunInMs: 2 * 60 * MINUTE_MS,
      threadMode: "fresh_session",
      dispatches: 0,
    },
  ] as const)("compacts a scheduled run at once when its next run is $label", (test) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const taskId = ScheduledTaskId.make("task-1");
      const base = records({ cacheExpiresInMs: 60 * MINUTE_MS });
      const data: IdleCompactionRecords = {
        ...base,
        runs: base.runs.map((run) =>
          "captured" in test ? { ...run, checkpointId: CheckpointId.make("checkpoint-1") } : run,
        ),
        messages: [{ ...base.messages[0]!, scheduledTaskId: taskId }],
      };
      let dispatches = 0;
      const done = yield* Deferred.make<void>();
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            if (span.name === "IdleCompactionService.compactWhenDue") {
              Deferred.doneUnsafe(done, Effect.void);
            }
          };
          return span;
        },
      });
      const task: ScheduledTask = {
        id: taskId,
        title: "Daily check",
        prompt: "Check the build",
        enabled: true,
        schedule: { type: "interval", everyMs: test.nextRunInMs },
        projectId: data.thread.projectId,
        threadId,
        sendMode: "queue",
        threadMode: "threadMode" in test ? test.threadMode : "continue",
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
        createdAt: DateTime.formatIso(at(-MINUTE_MS)),
        updatedAt: DateTime.formatIso(at()),
        lastRunAt: DateTime.formatIso(at(-MINUTE_MS)),
        nextRunAt: DateTime.formatIso(at(test.nextRunInMs)),
        lastRunStatus: "succeeded",
        lastRunError: null,
        runCount: 1,
      };
      const tasks = new Map([[taskId, task]]);
      if ("otherTaskNextRunInMs" in test) {
        const otherTaskId = ScheduledTaskId.make("task-2");
        tasks.set(otherTaskId, {
          ...task,
          id: otherTaskId,
          schedule: { type: "interval", everyMs: test.otherTaskNextRunInMs },
          nextRunAt: DateTime.formatIso(at(test.otherTaskNextRunInMs)),
        });
      }
      if ("once" in test) {
        tasks.set(taskId, {
          ...task,
          schedule: { type: "once", runAt: DateTime.formatIso(at(-MINUTE_MS)) },
          nextRunAt: null,
        });
        if (test.once === "removed") tasks.delete(taskId);
      }
      if ("webhook" in test) {
        tasks.set(taskId, {
          ...task,
          schedule: { type: "webhook", signature: null },
          nextRunAt: null,
        });
      }
      const runtimeLayer = makeIdleCompactionRuntime({
        settings: { idleCompaction: "onReturn" },
        tasks,
        onDispatch: () => {
          dispatches++;
        },
      });
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        // iglo.code: start before seeding so the startup re-arm scan finds an empty store.
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* settleStartupRearm;
        yield* sink.write({ events: seedEventsFromRecords(data, "scheduled") });
        if ("capturing" in test) {
          yield* outbox.enqueue([
            {
              id: "effect:idle-compaction-capture",
              commandId: CommandId.make("command:idle-compaction-capture"),
              threadId,
              request: {
                type: "checkpoint.capture",
                runId,
                scopeId: CheckpointScopeId.make("scope:idle-compaction-capture"),
              },
            },
          ]);
        }
        yield* Effect.yieldNow;
        yield* sink.write({
          events: [
            {
              id: EventId.make("scheduled-completed"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at(),
              payload: data.runs[0]!,
            },
          ],
        });
        yield* Deferred.await(done);
      }).pipe(Effect.provide(runtimeLayer), Effect.withTracer(tracer));
      expect(dispatches).toBe(test.dispatches);
    }),
  );

  it.effect("waits for the turn-end checkpoint before compacting inside the lead window", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      // The run completed with under two minutes of warm cache left, so the deadline is now.
      const data = records({ cacheExpiresInMs: MINUTE_MS });
      let dispatches = 0;
      const done = yield* Deferred.make<void>();
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            if (span.name === "IdleCompactionService.compactWhenDue") {
              Deferred.doneUnsafe(done, Effect.void);
            }
          };
          return span;
        },
      });
      const runtimeLayer = makeIdleCompactionRuntime({
        settings: { idleCompaction: "beforeCacheExpires" },
        onDispatch: () => {
          dispatches++;
        },
      });
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* sink.write({ events: seedEventsFromRecords(data, "lead-window") });
        yield* outbox.enqueue([
          {
            id: "effect:idle-compaction-lead-capture",
            commandId: CommandId.make("command:idle-compaction-lead-capture"),
            threadId,
            request: {
              type: "checkpoint.capture",
              runId,
              scopeId: CheckpointScopeId.make("scope:idle-compaction-lead-capture"),
            },
          },
        ]);
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* Effect.yieldNow;
        yield* sink.write({
          events: [
            {
              id: EventId.make("lead-window-completed"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at(),
              payload: data.runs[0]!,
            },
          ],
        });
        yield* Deferred.await(done);
      }).pipe(Effect.provide(runtimeLayer), Effect.withTracer(tracer));
      // Dispatching now spends the run's one idempotent command id while dispatch still treats
      // the run as busy, so the compaction never starts once the checkpoint lands.
      expect(dispatches).toBe(0);
    }),
  );

  it.effect.each(["idle", "checkpoint", "failed capture", "queued", "busy"] as const)(
    "rechecks context compaction without cache expiry (%s)",
    (scenario) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const data = records({ driver: "codex", usedTokens: 214_409, maxTokens: 258_400 });
        const runtimeLayer = compactionDispatchLayer("codex");
        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const service = yield* ForkContextRotationService.make;
          const store = yield* ProjectionStore.ProjectionStoreV2;
          yield* sink.write({ events: seedEventsFromRecords(data, "limit") });
          const addRun = (status: "running" | "queued") => {
            const next = RunId.make("next");
            return sink.write({
              events: [
                {
                  id: EventId.make("next-run"),
                  type: "run.created",
                  threadId,
                  runId: next,
                  occurredAt: at(),
                  payload: {
                    ...data.runs[0]!,
                    id: next,
                    ordinal: 2,
                    status,
                    startedAt: status === "queued" ? null : at(),
                    completedAt: null,
                    userMessageId: MessageId.make("next-message"),
                  },
                },
              ],
            });
          };
          if (scenario === "checkpoint" || scenario === "failed capture" || scenario === "queued") {
            yield* outbox.enqueue([
              {
                id: `effect:checkpoint.capture:${runId}`,
                commandId: CommandId.make("capture"),
                threadId,
                request: {
                  type: "checkpoint.capture",
                  runId,
                  scopeId: CheckpointScopeId.make("scope"),
                },
              },
            ]);
            const workerId = "checkpoint-worker";
            const effectId = `effect:checkpoint.capture:${runId}`;
            yield* outbox.claimNext({ workerId });
            const waiting = yield* service.check(threadId, runId).pipe(Effect.forkChild);
            yield* TestClock.adjust(1);
            expect((yield* store.getThreadProjection(threadId)).turnItems).toHaveLength(0);
            if (scenario === "queued") {
              yield* addRun("queued");
              expect(yield* outbox.fail({ workerId, effectId, error: "capture failed" })).toBe(
                true,
              );
              yield* Fiber.join(waiting);
            } else if (scenario === "failed capture") {
              // An older server already spent the original command id while capture was pending.
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`server:context-compact:${threadId}:${runId}`),
                messageId: MessageId.make(`context-compact:${threadId}:${runId}`),
                threadId,
                text: IDLE_COMPACTION_TEXT,
                attachments: [],
                createdBy: "agent",
                creationSource: "server",
                idleCompaction: "beforeCacheExpires",
                dispatchMode: { type: "start_immediately" },
              });
              expect(yield* outbox.fail({ workerId, effectId, error: "capture failed" })).toBe(
                true,
              );
              yield* Fiber.join(waiting);
              expect((yield* store.getThreadProjection(threadId)).runs).toHaveLength(2);
            } else {
              yield* Fiber.interrupt(waiting);
              yield* sink.write({
                events: [
                  {
                    id: EventId.make("captured"),
                    type: "run.updated",
                    threadId,
                    runId,
                    occurredAt: at(),
                    payload: { ...data.runs[0]!, checkpointId: CheckpointId.make("checkpoint") },
                  },
                ],
              });
            }
          }
          if (scenario === "checkpoint" || scenario === "busy") {
            const copies = yield* BackgroundCompactionService.BackgroundCompactions;
            yield* copies.reserve({ appThreadId: threadId, providerThreadId });
            const check = yield* service.check(threadId, runId).pipe(Effect.forkChild);
            yield* TestClock.adjust(1);
            expect((yield* store.getThreadProjection(threadId)).runs).toHaveLength(1);
            if (scenario === "busy") {
              yield* addRun("running");
            }
            yield* copies.dropWhere(() => true);
            yield* Fiber.join(check);
          } else {
            yield* service.check(threadId, runId);
          }
          yield* service.check(threadId, runId);
          const after = yield* store.getThreadProjection(threadId);
          const expected = scenario === "busy" || scenario === "queued" ? 0 : 1;
          expect(after.turnItems.filter((item) => item.type === "system_notice")).toHaveLength(
            expected,
          );
          expect(after.messages.filter((message) => message.text === "/compact")).toHaveLength(
            expected,
          );
          const effects = yield* outbox.listByCommandId(
            CommandId.make(`server:context-compact:v2:${threadId}:${runId}`),
          );
          expect(
            effects.filter((effect) => effect.request.type === "provider-turn.start"),
          ).toHaveLength(expected);
        }).pipe(Effect.provide(runtimeLayer));
      }),
  );

  it.effect(
    "rejects expired cache and stale run triggers but still compacts the current Claude run at its limit",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const data = records({ maxTokens: 300_000, cacheExpiresInMs: -MINUTE_MS });
        yield* sink.write({ events: seedEventsFromRecords(data, "expired") });
        const dispatch = (id: string) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`server:${id}`),
            messageId: MessageId.make(id),
            threadId,
            text: IDLE_COMPACTION_TEXT,
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            idleCompaction: "beforeCacheExpires",
            dispatchMode: { type: "start_immediately" },
          });
        yield* dispatch(`idle-compact:${threadId}:${runId}`);
        yield* dispatch(`context-compact:${threadId}:older-run`);
        expect((yield* store.getThreadProjection(threadId)).runs).toHaveLength(1);
        yield* dispatch(`context-compact:${threadId}:${runId}`);
        expect((yield* store.getThreadProjection(threadId)).runs).toHaveLength(2);
      }).pipe(Effect.provide(compactionDispatchLayer("claudeAgent"))),
  );

  // A Snooze or Settle that commits after the service's snapshot must not be undone by the stale
  // /compact. After a fresh-session schedule run, the /compact would hand the other provider's
  // conversation to an empty session, where it fails and marks the thread failed.
  it.effect.each([
    {
      label: "the user snoozed",
      seed: records,
      command: { type: "thread.snooze", snoozedUntil: DateTime.formatIso(at(60 * MINUTE_MS)) },
    },
    { label: "the user settled", seed: records, command: { type: "thread.settle" } },
    {
      label: "whose conversation is on another provider than its last scheduled run",
      seed: scheduledFreshRunAfterConversation,
      command: undefined,
    },
    // Losing this override lets a merged PR settle the thread over an open question.
    {
      label: "the user un-settled",
      seed: records,
      command: { type: "thread.unsettle", reason: "user" },
    },
  ] as const)("does not undo the state of a thread $label with an idle compaction", (test) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const runtimeLayer = compactionDispatchLayer("claudeAgent", "codex");
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const data = test.seed({ cacheExpiresInMs: 2 * MINUTE_MS });
        const latestRunId = data.runs.at(-1)!.id;
        yield* sink.write({ events: seedEventsFromRecords(data, "stale") });
        if (test.command !== undefined) {
          yield* orchestrator.dispatch({
            ...test.command,
            threadId,
            commandId: CommandId.make("user-action"),
          });
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:idle-compact:${threadId}:${latestRunId}`),
          messageId: MessageId.make(`idle-compact:${threadId}:${latestRunId}`),
          threadId,
          text: IDLE_COMPACTION_TEXT,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          idleCompaction: "beforeCacheExpires",
          dispatchMode: { type: "start_immediately" },
        });
        const after = yield* projections.getThreadProjection(threadId);
        if (test.command?.type === "thread.unsettle") {
          expect(after.runs).toHaveLength(data.runs.length + 1);
          expect(after.thread.settledOverride).toBe("active");
          return;
        }
        expect(after.runs.map((run) => run.id)).toEqual(data.runs.map((run) => run.id));
        if (test.command?.type === "thread.snooze") {
          expect(after.thread.snoozedUntil).not.toBeNull();
        } else if (test.command?.type === "thread.settle") {
          expect(after.thread.settledOverride).toBe("settled");
        }
      }).pipe(Effect.provide(runtimeLayer));
    }),
  );

  // The client offers this /compact from its own copy of the thread, which is behind while it
  // syncs. A /compact that failed reports no usage, so the conversation is still large and cold.
  it.effect.each([
    { label: "another device kept the cache warm", usage: {}, compacts: false },
    { label: "a run is under way", usage: { idleMs: 80 * MINUTE_MS }, busy: true, compacts: false },
    {
      label: "another device already compacted",
      usage: { idleMs: 80 * MINUTE_MS, usedTokens: 40_000 },
      text: "/compact",
      compacts: false,
    },
    {
      label: "the last /compact failed",
      usage: { idleMs: 80 * MINUTE_MS },
      text: "/compact",
      compacts: true,
    },
    { label: "the cache expired", usage: { idleMs: 80 * MINUTE_MS }, compacts: true },
    { label: "the last run reported no usage", usage: null, compacts: true },
  ] as const)("on return, when $label, compacting is $compacts", (test) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const settings = { idleCompaction: "onReturn" } as const;
      const adapter = {
        instanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("no provider session expected"),
      };
      const runtimeLayer = Layer.mergeAll(
        ProviderReplayHarness.layerWithRegistry(
          { name: "return-compaction-stale" },
          ProviderAdapterRegistry.layerFromAdapters([adapter] as unknown as Parameters<
            typeof ProviderAdapterRegistry.layerFromAdapters
          >[0]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false, settings },
        ),
        ServerSettings.layerTest(settings),
      );
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const data = records();
        const attemptId = RunAttemptId.make("attempt-1");
        const idleMs = test.usage?.idleMs ?? MINUTE_MS;
        const run = {
          ...data.runs[0]!,
          activeAttemptId: attemptId,
          completedAt: "busy" in test ? null : at(-idleMs),
          status: "busy" in test ? ("running" as const) : ("completed" as const),
        };
        const turn = { ...data.providerTurns[0]!, runAttemptId: attemptId };
        const seed = {
          ...data,
          runs: [run],
          messages: [{ ...data.messages[0]!, text: "text" in test ? test.text : "Explain" }],
          providerTurns: [
            test.usage === null
              ? { ...turn, tokenUsage: undefined }
              : {
                  ...turn,
                  tokenUsage: {
                    usedTokens: "usedTokens" in test.usage ? test.usage.usedTokens : 250_000,
                    updatedAt: DateTime.formatIso(at(-idleMs)),
                  },
                },
          ],
        };
        yield* sink.write({
          events: [
            ...seedEventsFromRecords(seed, "return"),
            {
              id: EventId.make("return:attempt"),
              type: "run-attempt.created",
              threadId,
              runId,
              occurredAt: at(-idleMs),
              payload: {
                id: attemptId,
                runId,
                attemptOrdinal: 1,
                rootNodeId: turn.nodeId,
                providerInstanceId: instanceId,
                providerThreadId,
                providerTurnId: turn.id,
                reason: "initial",
                status: "busy" in test ? "running" : "completed",
                startedAt: at(-idleMs),
                completedAt: "busy" in test ? null : at(-idleMs),
              },
            },
          ],
        });
        const stored = yield* projections.getThreadProjection(threadId);
        expect(isStaleReturnCompaction(stored, NOW_MS)).toBe(!test.compacts);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("return-compact"),
          messageId: MessageId.make("return-compact"),
          threadId,
          text: "/compact",
          attachments: [],
          createdBy: "user",
          creationSource: "mobile",
          idleCompaction: "onReturn",
          dispatchMode: { type: "queue_after_active" },
        });
        const after = yield* projections.getThreadProjection(threadId);
        expect(after.runs).toHaveLength(test.compacts ? 2 : 1);
      }).pipe(Effect.provide(runtimeLayer));
    }),
  );
});

describe("IdleCompactionService restart", () => {
  it.effect("re-arms a wait a restart dropped from the persisted cache expiry", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const data = records({ cacheExpiresInMs: 30 * MINUTE_MS });
      const dispatched: Array<string> = [];
      const runtimeLayer = makeIdleCompactionRuntime({
        settings: { idleCompaction: "beforeCacheExpires" },
        onDispatch: (commandId) => {
          dispatched.push(commandId);
        },
      });
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({ events: seedEventsFromRecords(data, "restart") });
        // No completion arrives after the restart; only the persisted run is left.
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* TestClock.adjust(27 * MINUTE_MS);
        expect(dispatched).toEqual([]);
        yield* TestClock.adjust(2 * MINUTE_MS);
      }).pipe(Effect.scoped, Effect.provide(runtimeLayer));
      expect(dispatched).toEqual(["server:idle-compact:idle-thread:run-1"]);
    }),
  );
});
