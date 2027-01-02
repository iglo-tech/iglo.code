import {
  CommandId,
  type EnvironmentId,
  MessageId,
  NodeId,
  type RunId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { type BotCardRecord, stuckCardKey, stuckCardRunId } from "@t3tools/contracts/bots";
import {
  isProviderNativeSubagentThread,
  ORCHESTRATION_V2_PROVIDER_STALLED_CODE,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RemoteTaskChild,
  WORKSPACE_MISSING_ERROR_CODE,
} from "@t3tools/contracts/orchestrationV2";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import { routineSpan } from "@t3tools/shared/observability";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import {
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreV2,
} from "../orchestration-v2/ProjectionStore.ts";
import {
  type BotStandstill,
  isSetupFailure,
  standstillNoticeKey,
  StuckWorkLimits,
  TOOL_ITEM_TYPES,
  waitsForOwnerNotice,
} from "../orchestration-v2/stuckWork.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { Scheduler } from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import { botCardReferenceField } from "./BotCardValidation.ts";
import { WorkerdBotsClient } from "./WorkerdBotsClient.ts";

/** Lets a start retry or a queued message take over before anyone hears of the failure. */
const SETTLE_MS = 60_000;
const FLEET_RETRY_MS = 30_000;
/** How soon a card its owner dismissed ends the work that waited for it. */
const DISMISSAL_CHECK_MS = 60_000;
/** Failures older than this were there before a restart and had their card then. */
const STARTUP_LOOKBACK_MS = 24 * 60 * 60_000;

const isThreadNotFound = Schema.is(ProjectionStoreThreadNotFoundError);

const timeText = (at: DateTime.Utc) =>
  new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(DateTime.toDateUtc(at));

/** Titles may name pull requests by number, which cards never do. */
const cardSubject = (title: string) =>
  botCardReferenceField({ kind: "blocker", title, body: "" }) === undefined
    ? reportLabel(title)
    : undefined;

function causeText({ failure, run }: BotStandstill) {
  const { model } = run.modelSelection;
  if (isSetupFailure(failure)) return "The folder for this work could not be prepared.";
  if (failure?.code === ORCHESTRATION_V2_PROVIDER_STALLED_CODE)
    return `The model ${model} stopped responding.`;
  if (failure?.code === WORKSPACE_MISSING_ERROR_CODE)
    return "The folder this work uses no longer exists.";
  switch (failure?.class) {
    case "usage_limit":
      return `The usage limit for ${model} is used up.`;
    case "permission_error":
      return `The provider refused ${model}, for example because its sign-in no longer works.`;
    case "transport_error":
      return `The connection to ${model} failed.`;
    case "validation_error":
      return `The provider rejected the request to ${model}.`;
    default:
      return `The model ${model} ended with an error.`;
  }
}

function triedText({ failure, run, resumes, providerOff }: BotStandstill) {
  if (resumes) return "Nothing is lost. You can also continue now on another model.";
  if (providerOff)
    return "Its provider is turned off in settings, so this work does not continue by itself.";
  if (run.stallRetryOfRunId !== undefined)
    return "iglo.code stopped the silent turn and tried once more on the same model. That did not finish either.";
  return failure?.code === ORCHESTRATION_V2_PROVIDER_STALLED_CODE
    ? "iglo.code stopped the silent turn."
    : "iglo.code did not try again by itself, because this error needs your decision.";
}

const count = (amount: number, noun: string) => `${amount} ${noun}${amount === 1 ? "" : "s"}`;

const cardKey = ({ run, failure }: BotStandstill) =>
  stuckCardKey(
    run.id,
    isSetupFailure(failure)
      ? DateTime.toEpochMillis(run.completedAt ?? run.requestedAt)
      : undefined,
  );

function stuckWorkCard(
  standstill: BotStandstill,
  done: { readonly commands: number; readonly files: number },
) {
  const { thread, run, failure, resumes, providerOff } = standstill;
  const subject = cardSubject(thread.title);
  const since = run.completedAt ?? run.requestedAt;
  const resetAt = failure?.resetAt == null ? undefined : DateTime.make(failure.resetAt);
  const work = [
    ...(done.commands === 0 ? [] : [`ran ${count(done.commands, "command")}`]),
    ...(done.files === 0 ? [] : [`changed ${count(done.files, "file")}`]),
  ];
  const setup = isSetupFailure(failure);
  return {
    kind: "blocker" as const,
    title: resumes
      ? `Paused by a usage limit${subject === undefined ? "" : `: ${subject}`}`
      : `Work stopped${subject === undefined ? "" : `: ${subject}`}`,
    body: [
      `${causeText(standstill)} This work has stood still since ${timeText(since)}.`,
      ...(!resumes
        ? []
        : [
            resetAt?._tag === "Some"
              ? `It continues by itself after ${timeText(DateTime.toUtc(resetAt.value))}.`
              : "It continues by itself once the limit resets.",
          ]),
      setup
        ? "The work itself has not started."
        : work.length === 0
          ? "The last turn had not run a command or changed a file yet."
          : `Before it stopped, the last turn ${work.join(" and ")}.`,
      triedText(standstill),
      ...(resumes
        ? []
        : setup
          ? ["Retry prepares the folder again and then starts the work."]
          : [
              `${providerOff ? "Pick another model, or turn the provider on and press Retry." : "Retry continues on the same model. You can also pick another model."} Either way, the agent first checks what already took effect.`,
            ]),
    ].join("\n\n"),
    selectionMode: "none" as const,
    dedupeKey: cardKey(standstill),
  };
}

const UNREACHABLE_CARD_PREFIX = "unreachable:";
const unreachableCardTask = ({ dedupeKey }: Pick<BotCardRecord, "dedupeKey">) =>
  dedupeKey?.startsWith(UNREACHABLE_CARD_PREFIX)
    ? NodeId.make(dedupeKey.slice(UNREACHABLE_CARD_PREFIX.length, dedupeKey.lastIndexOf(":")))
    : undefined;

function unreachableCard(
  taskId: NodeId,
  remote: OrchestrationV2RemoteTaskChild,
  since: DateTime.Utc,
) {
  const machine = cardSubject(remote.label);
  const work = remote.title === undefined ? undefined : cardSubject(remote.title);
  return {
    kind: "blocker" as const,
    title: `No answer from ${machine ?? "a linked machine"}`,
    body: [
      `${machine ?? "A linked machine"} has not answered since ${timeText(since)}. It runs ${work === undefined ? "a delegated task" : `the delegated task "${work}"`}, which may go on there unseen.`,
      "iglo.code keeps trying to reach it. Once it answers, the work is followed again and this card closes by itself.",
      "Check that the machine is on and connected.",
    ].join("\n\n"),
    selectionMode: "none" as const,
    dedupeKey: `${UNREACHABLE_CARD_PREFIX}${taskId}:${DateTime.toEpochMillis(since)}`,
  };
}

const make = Effect.fn("StuckWork.make")(function* () {
  const client = yield* WorkerdBotsClient;
  const threads = yield* ThreadManagementService;
  const projections = yield* ProjectionStoreV2;
  const environmentId: EnvironmentId = yield* (yield* ServerEnvironment).getEnvironmentId;
  const limits = yield* StuckWorkLimits;
  const due = new Map<ThreadId, number>();
  /** This machine's threads with a card that still waits, or with work that something holds. */
  const waiting = new Set<ThreadId>();
  /** Tasks on linked machines that stopped answering, by when to look at them again. */
  const unreachable = new Map<NodeId, { readonly parentThreadId: ThreadId; at: number }>();
  let loaded = false;
  let fleetRetryAt = 0;
  let dismissalCheckAt = 0;

  const note = (event: OrchestrationV2DomainEvent, now: number) => {
    const failed = event.type === "run.updated" && event.payload.status === "failed";
    if (failed || waiting.has(event.threadId) || due.has(event.threadId))
      due.set(event.threadId, now);
    // Cancelling a task ends its incident without an event on the task's own thread.
    if (event.type === "subagent.updated" && event.payload.childThreadId !== null) {
      if (waiting.has(event.payload.childThreadId)) due.set(event.payload.childThreadId, now);
    }
    if (
      event.type === "subagent.updated" &&
      (unreachable.has(event.payload.id) ||
        event.payload.remoteChild?.unreachableSince !== undefined)
    )
      unreachable.set(event.payload.id, { parentThreadId: event.threadId, at: now });
  };

  const ownCards = client
    .cards({ status: "all" })
    .pipe(
      Effect.map(({ cards = [] }) =>
        cards.filter(
          (card) =>
            card.environmentId === environmentId &&
            (stuckCardRunId(card) ?? unreachableCardTask(card)) !== undefined,
        ),
      ),
    );
  const isPending = (card: BotCardRecord) => card.status === "open" || card.status === "later";
  const isDelegated = ({ lineage, delegatedFrom }: OrchestrationV2AppThread) =>
    lineage.relationshipToParent === "subagent" || delegatedFrom != null;

  const doneBefore = Effect.fnUntraced(function* ({ thread, run }: BotStandstill) {
    const { turnItems } = yield* projections.getThreadRecords(thread.id, ["turnItems"], {
      turnItemTypes: ["command_execution", "file_change"],
      turnItemStatuses: ["completed"],
      turnItemRunIds: [
        run.id,
        ...(run.stallRetryOfRunId === undefined ? [] : [run.stallRetryOfRunId]),
      ],
    });
    return {
      commands: turnItems.filter((item) => item.type === "command_execution").length,
      files: new Set(
        turnItems.flatMap((item) =>
          item.type !== "file_change"
            ? []
            : (item.changes?.map((change) => change.path) ?? [item.fileName]),
        ),
      ).size,
    };
  });

  const post = Effect.fnUntraced(function* (
    { botId, thread }: Pick<BotStandstill, "botId" | "thread">,
    card: ReturnType<typeof stuckWorkCard> | ReturnType<typeof unreachableCard>,
    known: BotCardRecord | undefined,
  ) {
    if (known !== undefined && (!isPending(known) || known.body === card.body)) return;
    const target = { environmentId, threadId: thread.id };
    // Listed as closed, so the bot's new messages are not routed to a helper's thread.
    if (isDelegated(thread))
      yield* client.register(botId, {
        ...target,
        title: thread.title,
        status: "closed",
        ensureOnly: true,
      });
    // An automatic card finds its earlier self whatever became of it. Only a pending one is rewritten.
    yield* client.post({ ...target, ...card, botId, automaticResult: known === undefined });
    // Rewriting a card lists its thread as active again.
    if (known !== undefined && isDelegated(thread))
      yield* client.register(botId, { ...target, title: thread.title, status: "closed" });
  });

  const tellParent = ({ task, run, thread }: BotStandstill) => {
    if (task === undefined) return Effect.void;
    const key = standstillNoticeKey(task.taskId, run.id);
    const label = reportLabel(thread.title);
    return threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:${key}`),
        messageId: MessageId.make(`message:${key}`),
        threadId: task.parentThreadId,
        text: waitsForOwnerNotice(task.taskId),
        notification: {
          source: { kind: "delegated_task", taskIds: [task.taskId], childThreadId: thread.id },
          outcome: "updated",
          summary: `Delegated task${label === undefined ? "" : ` "${label}"`} waits for the owner`,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.asVoid,
        // A parent whose provider is off takes no message. The next check tries again.
        Effect.catchTags({ ThreadManagementProviderInstanceDisabledError: () => Effect.void }),
      );
  };

  /** When to look again, or nothing until the thread changes. */
  const check = Effect.fn("StuckWork.check")(function* (
    threadId: ThreadId,
    cards: ReadonlyArray<BotCardRecord>,
    now: number,
  ) {
    const incident = yield* threads.botIncident(threadId).pipe(
      Effect.catchIf(
        ({ cause }) => isThreadNotFound(cause),
        () => Effect.undefined,
      ),
    );
    const mine = cards.filter(
      (card) => card.threadId === threadId && stuckCardRunId(card) !== undefined,
    );
    for (const card of mine)
      if (isPending(card) && (incident === undefined || card.dedupeKey !== cardKey(incident)))
        yield* client.setStatus({ cardId: card.id, status: "dismissed" });
    if (incident === undefined) {
      waiting.delete(threadId);
      return undefined;
    }
    const { run, resumes, thread } = incident;
    const known = mine.find((card) => card.dedupeKey === cardKey(incident));
    waiting.add(threadId);
    // The owner decided against continuing, so the work ends with the failure it has.
    if (known?.status === "dismissed") {
      waiting.delete(threadId);
      if (
        thread.unsettledAt == null ||
        DateTime.toEpochMillis(thread.unsettledAt) < known.updatedAt
      )
        yield* threads.dispatch({
          type: "thread.settle",
          commandId: CommandId.make(`server:stuck-work-dismissed:${run.id}:${known.updatedAt}`),
          threadId,
        });
      return undefined;
    }
    // A card already posted stays while the thread is snoozed or held: only its owner, or newer
    // work, ends it.
    if (incident.held) return undefined;
    // A snooze that only covers the wait for an automatic resume does not mean "later".
    const recovery = thread.limitRecovery?.runId === run.id ? thread.limitRecovery : undefined;
    const snoozedToResume = recovery?.autoResume === true && recovery.snooze === true;
    const snoozedUntil =
      resumes || snoozedToResume || thread.snoozedUntil == null
        ? 0
        : DateTime.toEpochMillis(thread.snoozedUntil);
    if (snoozedUntil > now) return snoozedUntil;
    const settledAt =
      DateTime.toEpochMillis(run.completedAt ?? run.requestedAt) + (resumes ? 0 : SETTLE_MS);
    if (settledAt > now) return settledAt;
    yield* post(incident, stuckWorkCard(incident, yield* doneBefore(incident)), known);
    waiting.add(threadId);
    if (!resumes) yield* tellParent(incident);
    return undefined;
  });

  /** When to look again at a task whose machine does not answer, or nothing until that changes. */
  const checkMachine = Effect.fn("StuckWork.checkMachine")(function* (
    taskId: NodeId,
    parentThreadId: ThreadId,
    cards: ReadonlyArray<BotCardRecord>,
    now: number,
  ) {
    const { thread, subagents } = yield* projections.getThreadRecords(
      parentThreadId,
      ["subagents"],
      { subagentIds: [taskId] },
    );
    const task = subagents.find((candidate) => candidate.id === taskId);
    const remote = task?.result === null ? task.remoteChild : undefined;
    const since =
      remote?.unreachableSince === undefined
        ? undefined
        : DateTime.makeUnsafe(remote.unreachableSince);
    const botId = since === undefined ? undefined : yield* threads.owningBotId(parentThreadId);
    const card =
      remote === undefined || since === undefined || botId === undefined
        ? undefined
        : { botId, since, ...unreachableCard(taskId, remote, since) };
    const mine = cards.filter((candidate) => unreachableCardTask(candidate) === taskId);
    for (const old of mine)
      if (isPending(old) && old.dedupeKey !== card?.dedupeKey)
        yield* client.setStatus({ cardId: old.id, status: "dismissed" });
    if (card === undefined) {
      unreachable.delete(taskId);
      return;
    }
    const { botId: owner, since: from, ...content } = card;
    const at = DateTime.toEpochMillis(from) + Duration.toMillis(limits.unreachable);
    unreachable.set(taskId, { parentThreadId, at: at > now ? at : Infinity });
    if (at > now || mine.some(({ dedupeKey }) => dedupeKey === content.dedupeKey)) return;
    yield* post({ botId: owner, thread }, content, undefined);
  });

  const sweep = Effect.fn("StuckWork.sweep", { attributes: routineSpan })(
    function* () {
      const now = yield* Clock.currentTimeMillis;
      if (now < fleetRetryAt) return;
      if (!loaded) {
        for (const card of yield* ownCards) {
          const taskId = unreachableCardTask(card);
          // One dismissed while the server was down still has to end its work.
          if (taskId === undefined) due.set(card.threadId, now);
          else if (isPending(card))
            unreachable.set(taskId, { parentThreadId: card.threadId, at: now });
        }
        for (const id of yield* projections.listThreadsFailedSince(
          DateTime.makeUnsafe(now - STARTUP_LOOKBACK_MS),
        ))
          due.set(id, now);
        loaded = true;
      }
      if (now >= dismissalCheckAt) {
        dismissalCheckAt = now + DISMISSAL_CHECK_MS;
        for (const id of waiting) due.set(id, now);
      }
      const ready = [...due].filter(([, at]) => at <= now).map(([id]) => id);
      const machines = [...unreachable].filter(([, { at }]) => at <= now);
      if (ready.length === 0 && machines.length === 0) return;
      const cards = yield* ownCards;
      for (const [taskId, entry] of machines)
        yield* checkMachine(taskId, entry.parentThreadId, cards, now).pipe(
          Effect.catchCause((cause) => {
            entry.at = now + FLEET_RETRY_MS;
            unreachable.set(taskId, entry);
            return Effect.logWarning("bots.stuck-work.machine-check-failed", { taskId, cause });
          }),
        );
      for (const threadId of ready) {
        // An event during the check asks for another one.
        due.delete(threadId);
        const again = yield* check(threadId, cards, now).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("bots.stuck-work.check-failed", { threadId, cause }).pipe(
              Effect.as(now + FLEET_RETRY_MS),
            ),
          ),
        );
        if (again !== undefined && !due.has(threadId)) due.set(threadId, again);
      }
    },
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        fleetRetryAt = (yield* Clock.currentTimeMillis) + FLEET_RETRY_MS;
        yield* Effect.logWarning("bots.stuck-work.sweep-failed", { cause });
      }),
    ),
  );

  /** Tool calls that run now. A restart ends them, so none outlives this process. */
  const tools = new Map<
    TurnItemId,
    {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly startedAt: number;
      asked: boolean;
    }
  >();
  const longToolMs = Duration.toMillis(limits.longTool);
  const toolQuestion = (id: TurnItemId) => MessageId.make(`message:long-tool-call:${id}`);

  const queuedQuestion = Effect.fnUntraced(function* (threadId: ThreadId, id: TurnItemId) {
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      runForMessageId: toolQuestion(id),
    });
    return runs.find((run) => run.status === "queued" && run.userMessageId === toolQuestion(id));
  });

  const noteTool = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent, now: number) {
    if (event.type !== "turn-item.updated") return;
    const item = event.payload;
    if (!TOOL_ITEM_TYPES.some((type) => type === item.type)) return;
    const known = tools.get(item.id);
    if (item.status === "running") {
      // Waiting for a delegated task is no long call: that task has its own checks.
      const waits =
        item.type === "dynamic_tool" && /delegate_task|thread_wait/.test(item.toolName ?? "");
      if (known === undefined && item.runId !== null && !waits)
        tools.set(item.id, {
          threadId: item.threadId,
          runId: item.runId,
          startedAt: item.startedAt === null ? now : DateTime.toEpochMillis(item.startedAt),
          asked: false,
        });
      return;
    }
    if (known === undefined) return;
    tools.delete(item.id);
    if (!known.asked) return;
    const queued = yield* queuedQuestion(item.threadId, item.id);
    if (queued !== undefined)
      yield* threads.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`server:long-tool-call-ended:${item.id}`),
        threadId: item.threadId,
        runId: queued.id,
      });
  });

  const askAboutLongTools = Effect.fn("StuckWork.askAboutLongTools", {
    attributes: routineSpan,
  })(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const [id, tool] of tools) {
      if (tool.asked || now - tool.startedAt < longToolMs) continue;
      const { thread, runs, runtimeRequests } = yield* projections.getThreadRecords(
        tool.threadId,
        ["runs", "runtimeRequests"],
        { runIds: [tool.runId], runtimeRequestStatuses: ["pending"] },
      );
      // A pending request explains the wait for as long as it is open.
      if (runtimeRequests.length > 0) continue;
      tool.asked = true;
      // A dev server left running after its turn is no long call, and a provider's own subagent
      // takes no messages.
      if (!runs.some((run) => run.status === "running") || isProviderNativeSubagentThread(thread))
        continue;
      yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:long-tool-call:${id}`),
          messageId: toolQuestion(id),
          threadId: tool.threadId,
          text: `One of your tool calls has been running for over ${Math.round(longToolMs / 60_000)} minutes. Is that intended? If it is, let it run and carry on. If it hangs, stop it and continue another way. iglo.code does not stop it and asks only once per call.`,
          notification: {
            source: { kind: "system" },
            outcome: "updated",
            summary: "A tool call has been running for over an hour",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.andThen(queuedQuestion(tool.threadId, id)),
          // Where the provider takes messages without stopping the tool, it reads this one sooner.
          Effect.flatMap((queued) =>
            queued === undefined
              ? Effect.void
              : threads.steerQueuedRun({
                  commandId: CommandId.make(`server:long-tool-call-steer:${id}`),
                  threadId: tool.threadId,
                  queuedRunId: queued.id,
                }),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("bots.stuck-work.long-tool-question-failed", {
              threadId: tool.threadId,
              cause,
            }),
          ),
        );
    }
  });

  return { note, sweep, noteTool, askAboutLongTools };
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const work = yield* make();
    const scheduler = yield* Scheduler;
    const threads = yield* ThreadManagementService;
    const { configured } = yield* WorkerdBotsClient;
    yield* forkParked(
      Stream.runForEach(threads.streamReactorEvents("withTurnItems"), (event) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          if (configured) work.note(event, now);
          yield* work.noteTool(event, now);
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("bots.stuck-work.event-failed", { threadId: event.threadId, cause }),
          ),
        ),
      ),
    );
    if (configured) yield* scheduler.register("stuck-work-cards", work.sweep());
    yield* scheduler.register("long-tool-calls", work.askAboutLongTools());
  }),
);
