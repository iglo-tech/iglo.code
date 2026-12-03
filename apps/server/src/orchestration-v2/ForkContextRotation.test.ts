import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import {
  CONTEXT_LIMIT_COMPACTION_SIGNAL,
  CONTEXT_ROTATION_SIGNAL,
  compactionFailedPermanently,
  contextLimitCompactionMessageId,
  contextRotationDecision,
  contextRotationRequested,
} from "./ForkContextRotation.ts";
import * as ForkContextRotationService from "./ForkContextRotationService.ts";
import type { IdleCompactionRecords } from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

const NOW_MS = Date.parse("2026-12-03T12:00:00.000Z");
const MINUTE_MS = 60_000;
const at = (offset = 0) => DateTime.makeUnsafe(NOW_MS + offset);
const threadId = ThreadId.make("long-thread");
const runId = RunId.make("run-1");
const attemptId = RunAttemptId.make("attempt-1");
const providerThreadId = ProviderThreadId.make("provider-thread");
const sessionId = ProviderSessionId.make("session");

type Records = { -readonly [Key in keyof IdleCompactionRecords]: IdleCompactionRecords[Key] };

function records(
  input: {
    readonly driver?: string;
    readonly usedTokens?: number;
    readonly maxTokens?: number | null;
    readonly usageAttemptId?: RunAttemptId | null;
  } = {},
): Records {
  const instanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId, model: "model" };
  const messageId = MessageId.make("message-1");
  const nodeId = NodeId.make("root-node");
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Topic",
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
        activeAttemptId: attemptId,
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
        text: "Keep going",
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
        driver: ProviderDriverKind.make(input.driver ?? "codex"),
        providerInstanceId: instanceId,
        providerSessionId: sessionId,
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
        runAttemptId: input.usageAttemptId === undefined ? attemptId : input.usageAttemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        tokenUsage: {
          usedTokens: input.usedTokens ?? 160_000,
          ...(input.maxTokens === null ? {} : { maxTokens: input.maxTokens ?? 200_000 }),
          updatedAt: DateTime.formatIso(at()),
        },
      },
    ],
    runtimeRequests: [],
    turnItems: [],
    contextTransfers: [],
  };
}

const decide = (data: IdleCompactionRecords, threshold = 0.78) =>
  contextRotationDecision(data, { threshold, nowMs: NOW_MS });

const limitCompactionMessage = (
  message: Records["messages"][number],
): Records["messages"][number] => ({
  ...message,
  id: MessageId.make(contextLimitCompactionMessageId(threadId, runId)),
  text: "/compact",
  createdBy: "agent",
  creationSource: "server",
  idleCompaction: "beforeCacheExpires",
});

describe("contextRotationDecision", () => {
  it("acts only at or over the ratio, on the usage the latest run reported", () => {
    expect(decide(records()).type).toBe("over_limit");
    expect(decide(records({ usedTokens: 150_000 })).type).toBe("none");
    expect(decide(records(), 0.81).type).toBe("none");
    // Usage from an earlier run describes a context this run may have replaced.
    expect(decide(records({ usageAttemptId: RunAttemptId.make("older") })).type).toBe("none");
  });

  it("degrades explicitly when the provider reports no window", () => {
    expect(decide(records({ maxTokens: null })).type).toBe("unknown_window");
  });

  it("leaves busy threads and completed compactions alone, and rotates after a failed one", () => {
    const busy = records();
    busy.runtimeRequests = [{ status: "pending" } as Records["runtimeRequests"][number]];
    expect(decide(busy).type).toBe("none");

    const compacted = records();
    compacted.messages = [{ ...compacted.messages[0]!, text: "/compact" }];
    expect(decide(compacted).type).toBe("none");

    const failed = records();
    failed.runs = [{ ...failed.runs[0]!, status: "failed" }];
    expect(decide(failed).type).toBe("none");
    // A `/compact` the user sent is theirs to retry.
    failed.messages = [{ ...failed.messages[0]!, text: "/compact" }];
    expect(decide(failed).type).toBe("none");
    failed.runs = [
      {
        ...failed.runs[0]!,
        userMessageId: MessageId.make(contextLimitCompactionMessageId(threadId, runId)),
      },
    ];
    failed.messages = [limitCompactionMessage(failed.messages[0]!)];
    expect(decide(failed).type).toBe("limit_compaction_failed");
  });

  it("leaves a thread alone until its first run after a role change", () => {
    const changed = records();
    changed.thread = { ...changed.thread, agentRoleChangedAt: at(-MINUTE_MS / 2) };
    expect(decide(changed).type).toBe("none");
    // The limit's own `/compact` is not that fresh run, so it cannot re-enable the trigger.
    const compactRunId = RunId.make("run-2");
    const compactMessage = {
      ...limitCompactionMessage(changed.messages[0]!),
      runId: compactRunId,
      createdAt: at(-MINUTE_MS / 4),
    };
    changed.runs = [
      ...changed.runs,
      {
        ...changed.runs[0]!,
        id: compactRunId,
        ordinal: 2,
        userMessageId: compactMessage.id,
        status: "failed",
        requestedAt: at(-MINUTE_MS / 4),
        startedAt: at(-MINUTE_MS / 4),
      },
    ];
    changed.messages = [...changed.messages, compactMessage];
    expect(decide(changed).type).toBe("none");
    changed.thread = { ...changed.thread, agentRoleChangedAt: at(-2 * MINUTE_MS) };
    expect(decide(changed).type).toBe("limit_compaction_failed");
  });

  it("never compacts or rotates a read-only consultation", () => {
    const consult = records();
    consult.thread = {
      ...consult.thread,
      readOnly: true,
      lineage: {
        rootThreadId: ThreadId.make("parent"),
        parentThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent",
      },
    };
    expect(decide(consult).type).toBe("none");
  });
});

describe("contextRotationRequested", () => {
  const marker = IdAllocator.derive.runSignalTurnItem({ runId, signal: CONTEXT_ROTATION_SIGNAL });
  const nextRun = { ...records().runs[0]!, id: RunId.make("run-2"), ordinal: 2 };
  const requested = (
    nativeIds: { readonly attempt?: string; readonly thread: string },
    items: ReadonlyArray<TurnItemId>,
  ) =>
    contextRotationRequested({
      projectionStore: {
        getTurnItem: ({ itemId }) =>
          Effect.succeed(
            items.includes(itemId) ? ({ id: itemId } as OrchestrationV2TurnItem) : null,
          ),
      },
      derive: IdAllocator.derive,
      threadId,
      runs: [records().runs[0]!, nextRun],
      attempts: [
        {
          id: attemptId,
          ...(nativeIds.attempt === undefined ? {} : { nativeThreadId: nativeIds.attempt }),
        },
      ],
      providerThread: {
        ...records().providerThreads[0]!,
        nativeThreadRef: {
          driver: ProviderDriverKind.make("codex"),
          nativeId: nativeIds.thread,
          strength: "strong",
        },
      },
      runOrdinal: 2,
    });

  it.effect("rotates the session the marked run ran in, and only that one", () =>
    Effect.gen(function* () {
      expect(yield* requested({ attempt: "native-1", thread: "native-1" }, [marker])).toBe(true);
      expect(yield* requested({ thread: "native-1" }, [marker])).toBe(true);
      expect(yield* requested({ attempt: "native-1", thread: "native-1" }, [])).toBe(false);
      // A retried start after the replacement opened already runs in the new session.
      expect(yield* requested({ attempt: "native-1", thread: "native-2" }, [marker])).toBe(false);
    }),
  );
});

const serviceHarness = (input: {
  readonly data: Records;
  readonly ratio?: number | null;
  readonly liveCompacts?: boolean;
  readonly events?: ReadonlyArray<RunId>;
  readonly recentThreads?: boolean;
  /** Interrupts this many dispatches first, like a crash between the notice and the send. */
  readonly interruptDispatches?: number;
}) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);
    const projection: OrchestrationV2ThreadProjection = {
      ...input.data,
      attempts: [],
      nodes: [],
      subagents: [],
      providerSessions: [],
      plans: [],
      checkpointScopes: [],
      checkpoints: [],
      contextHandoffs: [],
      visibleTurnItems: [],
      updatedAt: at(),
    };
    const commands: Array<{ readonly type: string; readonly commandId: string }> = [];
    let interrupts = input.interruptDispatches ?? 0;
    const written = new Map<TurnItemId, OrchestrationV2TurnItem>();
    const completed = (id: RunId): OrchestrationV2DomainEvent => ({
      id: EventId.make(`completed-${id}`),
      type: "run.updated",
      threadId,
      runId: id,
      occurredAt: at(),
      payload: projection.runs.find((run) => run.id === id)!,
    });
    const dependencies = Layer.mergeAll(
      Layer.mock(Orchestrator.OrchestratorV2)({
        streamDomainEvents: Stream.fromIterable((input.events ?? []).map(completed)),
        dispatch: (command) =>
          interrupts-- > 0
            ? Effect.interrupt
            : Effect.sync(() => {
                commands.push(command);
                return { sequence: 1, storedEvents: [] };
              }),
      }),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        listActiveThreads: () =>
          Effect.succeed(input.recentThreads === true ? [projection.thread] : []),
        getThread: () => Effect.succeed(projection.thread),
        getThreadRecords: (_threadId, _keys, options) =>
          Effect.succeed({
            ...projection,
            turnItems:
              options?.turnItemTypes !== undefined
                ? projection.turnItems.filter((item) => options.turnItemTypes!.includes(item.type))
                : projection.turnItems,
          }),
        getTurnItem: ({ itemId }) => Effect.succeed(written.get(itemId) ?? null),
      }),
      Layer.mock(EventSink.EventSinkV2)({
        write: ({ events }) =>
          Effect.sync(() => {
            for (const event of events)
              if (event.type === "turn-item.updated") written.set(event.payload.id, event.payload);
            return [];
          }),
      }),
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
        get: () =>
          Effect.succeed(
            input.liveCompacts === undefined
              ? Option.none()
              : Option.some(
                  (input.liveCompacts ? { compactThread: () => Effect.void } : {}) as never,
                ),
          ),
      }),
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          ...(input.ratio === undefined ? {} : { contextRotationRatio: input.ratio }),
        }),
      }),
      IdAllocator.layer,
    );
    yield* Effect.gen(function* () {
      const service = yield* ForkContextRotationService.make;
      yield* service.start();
      // Settle the forked stream and re-arm fibers on the test clock.
      yield* TestClock.adjust(MINUTE_MS);
    }).pipe(Effect.scoped, Effect.provide(dependencies));
    const notice = (signal: string) =>
      written.get(IdAllocator.derive.runSignalTurnItem({ runId, signal }));
    return { commands, notice };
  });

describe("ForkContextRotationService", () => {
  const harness = serviceHarness;

  it.effect("compacts once, with a visible notice, where the provider can compact", () =>
    Effect.gen(function* () {
      // Duplicate completions of one run reuse one command id, which the orchestrator dedupes.
      const result = yield* harness({ data: records(), events: [runId, runId] });
      expect(new Set(result.commands.map((command) => command.commandId))).toEqual(
        new Set(["server:context-compact:long-thread:run-1"]),
      );
      expect(result.commands[0]).toMatchObject({
        type: "message.dispatch",
        text: "/compact",
        messageId: "context-compact:long-thread:run-1",
        idleCompaction: "beforeCacheExpires",
      });
      expect(result.notice(CONTEXT_LIMIT_COMPACTION_SIGNAL)).toMatchObject({
        type: "system_notice",
        message: expect.stringContaining("80% of the window"),
      });
      expect(result.notice(CONTEXT_ROTATION_SIGNAL)).toBeUndefined();
    }),
  );

  it.effect("marks the run for rotation when the provider cannot compact", () =>
    Effect.gen(function* () {
      const fx = yield* harness({ data: records({ driver: "fx" }), events: [runId] });
      expect(fx.commands).toEqual([]);
      expect(fx.notice(CONTEXT_ROTATION_SIGNAL)?.type).toBe("system_notice");
      // A live session answers for itself, even for a driver that usually compacts.
      const live = yield* harness({ data: records(), liveCompacts: false, events: [runId] });
      expect(live.commands).toEqual([]);
      expect(live.notice(CONTEXT_ROTATION_SIGNAL)?.type).toBe("system_notice");
    }),
  );

  it.effect(
    "does nothing without a window, below the ratio, when off, or after the provider compacted",
    () =>
      Effect.gen(function* () {
        for (const run of [
          yield* harness({ data: records({ maxTokens: null }), events: [runId] }),
          yield* harness({ data: records({ usedTokens: 100_000 }), events: [runId] }),
          yield* harness({ data: records(), ratio: null, events: [runId] }),
        ]) {
          expect(run.commands).toEqual([]);
          expect(run.notice(CONTEXT_ROTATION_SIGNAL)).toBeUndefined();
          expect(run.notice(CONTEXT_LIMIT_COMPACTION_SIGNAL)).toBeUndefined();
        }
        const autoCompacted = records();
        autoCompacted.turnItems = [
          {
            id: TurnItemId.make("auto-compaction"),
            threadId,
            runId,
            nodeId: NodeId.make("root-node"),
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: "Context compacted",
            startedAt: at(),
            completedAt: at(),
            updatedAt: at(),
            type: "compaction",
            driver: ProviderDriverKind.make("codex"),
          },
        ];
        const provider = yield* harness({ data: autoCompacted, events: [runId] });
        expect(provider.commands).toEqual([]);
      }),
  );

  it.effect("re-checks recently settled threads after a restart", () =>
    Effect.gen(function* () {
      const result = yield* harness({ data: records(), recentThreads: true });
      expect(result.commands.map((command) => command.commandId)).toEqual([
        "server:context-compact:long-thread:run-1",
      ]);
    }),
  );
});

describe("ForkContextRotationService recovery", () => {
  it.effect("still compacts when a check stopped after writing its notice", () =>
    Effect.gen(function* () {
      const result = yield* serviceHarness({
        data: records(),
        events: [runId, runId],
        interruptDispatches: 1,
      });
      expect(result.notice(CONTEXT_LIMIT_COMPACTION_SIGNAL)?.type).toBe("system_notice");
      expect(result.commands.map((command) => command.commandId)).toContain(
        "server:context-compact:long-thread:run-1",
      );
    }),
  );

  const failedCompaction = (items: ReadonlyArray<OrchestrationV2TurnItem>) => {
    const data = records();
    data.runs = [
      {
        ...data.runs[0]!,
        status: "failed",
        userMessageId: MessageId.make(contextLimitCompactionMessageId(threadId, runId)),
      },
    ];
    data.messages = [limitCompactionMessage(data.messages[0]!)];
    data.turnItems = [...items];
    return data;
  };
  const errorItem = (message: string): OrchestrationV2TurnItem => ({
    id: TurnItemId.make(`error:${message}`),
    threadId,
    runId,
    nodeId: NodeId.make("root-node"),
    providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "failed",
    title: "Provider turn failed",
    startedAt: at(),
    completedAt: at(),
    updatedAt: at(),
    type: "error",
    failure: { class: "provider_error", message, code: null, retryable: null },
  });

  it("rotates only when the provider cannot compact", () => {
    expect(
      compactionFailedPermanently([
        errorItem(
          "This provider does not support /compact. Start a new thread to continue with a fresh context.",
        ),
      ]),
    ).toBe(true);
    expect(compactionFailedPermanently([errorItem("Usage limit reached")])).toBe(false);
    expect(compactionFailedPermanently([])).toBe(false);
  });

  it.effect("waits after a transient compaction failure and rotates after a refusal", () =>
    Effect.gen(function* () {
      const transient = yield* serviceHarness({
        data: failedCompaction([errorItem("Network connection lost")]),
        events: [runId],
      });
      expect(transient.notice(CONTEXT_ROTATION_SIGNAL)).toBeUndefined();
      const refused = yield* serviceHarness({
        data: failedCompaction([
          errorItem("This provider does not support /compact. Start a new thread."),
        ]),
        events: [runId],
      });
      expect(refused.notice(CONTEXT_ROTATION_SIGNAL)?.type).toBe("system_notice");
      expect(refused.commands).toEqual([]);
    }),
  );
});
