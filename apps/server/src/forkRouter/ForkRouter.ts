import {
  type AgentRoleName,
  ForkRouterError,
  type ForkRouterMove,
  type ForkRouterMoveInput,
  type ForkRouterMoveResult,
  type ForkRouterPreviewInput,
  type ForkRouterPreviewResult,
  type ForkRouterReadInput,
  type ForkRouterReadResult,
  type ForkRouterRouting,
  type ForkRouterSendInput,
  type ForkRouterSendResult,
  type ForkRouterStats,
  type ForkRouterTarget,
  MessageId,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import {
  boundTopics,
  buildClassifierPrompt,
  choiceCandidates,
  decideFromModel,
  findQuotedTopic,
  lexicalScores,
  parseClassifierReply,
  type RouterRole,
  type RouterTopic,
  searchKeywords,
} from "./forkRouterRanking.ts";

/** One line of the router's ledger: how a message was routed, or that one was moved. */
export type ForkRouterLedgerEntry =
  | {
      readonly kind: "routed";
      readonly at: string;
      readonly messageId: MessageId;
      readonly threadId: ThreadId;
      readonly role: AgentRoleName | null;
      readonly routing: ForkRouterRouting;
      readonly createdThread: boolean;
    }
  | {
      readonly kind: "moved";
      readonly at: string;
      readonly sourceThreadId: ThreadId;
      readonly sourceMessageId: MessageId;
      readonly targetThreadId: ThreadId;
      readonly targetMessageId: MessageId;
      readonly role: AgentRoleName | null;
      readonly createdThread: boolean;
    };

export type RouterTopicListing = Omit<RouterTopic, "recent">;

export interface RouterThreadInfo {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly title: string;
  readonly role: AgentRoleName | null;
  readonly archived: boolean;
}

/** What the router reads and writes; the live layer adapts iglo.code's services to it. */
export interface ForkRouterPorts {
  readonly roles: Effect.Effect<ReadonlyArray<RouterRole>, ForkRouterError>;
  /** Listed, unarchived threads bound to a role. */
  readonly topics: Effect.Effect<ReadonlyArray<RouterTopicListing>, ForkRouterError>;
  readonly recentMessages: (threadId: ThreadId) => Effect.Effect<RouterTopic["recent"]>;
  readonly threadInfo: (
    threadId: ThreadId,
  ) => Effect.Effect<RouterThreadInfo | null, ForkRouterError>;
  /** The cheap text generation model's reply; fails when none can answer. */
  readonly generate: (prompt: string) => Effect.Effect<string, ForkRouterError>;
  /** Threads whose messages contain this word. */
  readonly searchMessages: (word: string) => Effect.Effect<ReadonlyArray<ThreadId>>;
  readonly threshold: Effect.Effect<number>;
  readonly sendToThread: (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly messageId: MessageId;
    readonly text: string;
  }) => Effect.Effect<void, ForkRouterError>;
  readonly createTopic: (input: {
    readonly threadId: ThreadId;
    readonly role: AgentRoleName;
    readonly projectId: ProjectId;
    readonly messageId: MessageId;
    readonly text: string;
  }) => Effect.Effect<void, ForkRouterError>;
  readonly userMessage: (
    threadId: ThreadId,
    messageId: MessageId,
  ) => Effect.Effect<
    { readonly text: string; readonly attachments: number } | null,
    ForkRouterError
  >;
  /** Listed threads created in the window, for the §9 creation counts. */
  readonly threadsCreated: (window: {
    readonly sinceMs: number | null;
    readonly untilMs: number;
  }) => Effect.Effect<
    ReadonlyArray<{
      readonly id: ThreadId;
      readonly role: AgentRoleName | null;
      readonly createdBy: string;
      readonly creationSource: string;
      readonly createdAtMs: number;
    }>,
    ForkRouterError
  >;
  readonly appendLedger: (entry: ForkRouterLedgerEntry) => Effect.Effect<void, ForkRouterError>;
  readonly readLedger: Effect.Effect<ReadonlyArray<ForkRouterLedgerEntry>, ForkRouterError>;
  readonly randomId: Effect.Effect<string>;
}

export interface ForkRouterShape {
  readonly preview: (
    input: ForkRouterPreviewInput,
  ) => Effect.Effect<ForkRouterPreviewResult, ForkRouterError>;
  readonly send: (
    input: ForkRouterSendInput,
  ) => Effect.Effect<ForkRouterSendResult, ForkRouterError>;
  readonly move: (
    input: ForkRouterMoveInput,
  ) => Effect.Effect<ForkRouterMoveResult, ForkRouterError>;
  readonly read: (
    input: ForkRouterReadInput,
  ) => Effect.Effect<ForkRouterReadResult, ForkRouterError>;
}

export class ForkRouter extends Context.Service<ForkRouter, ForkRouterShape>()(
  "t3/forkRouter/ForkRouter",
) {}

/** Router-created topic threads carry this id prefix, so thread lists can tell them apart. */
export const ROUTER_THREAD_ID_PREFIX = "thread:router:";
const GENERATION_TIMEOUT = "30 seconds";
const MAX_MANUAL_THREAD_IDS = 20;

const routerError = (message: string) => new ForkRouterError({ message });

const isoOf = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const nowIso = Effect.map(Clock.currentTimeMillis, isoOf);

const parseTime = (value: string | undefined, field: string) => {
  if (value === undefined) return Effect.succeed(null);
  const ms = Date.parse(value);
  return Number.isNaN(ms)
    ? Effect.fail(routerError(`${field} is not an ISO date-time: ${value}`))
    : Effect.succeed(ms);
};

export const make = (ports: ForkRouterPorts): ForkRouterShape => {
  // Check, deliver, and record run one at a time, so a retry racing its original sees its record.
  const deliveryLock = Semaphore.makeUnsafe(1);
  const loadTopics = Effect.fn("ForkRouter.loadTopics")(function* (
    roles: ReadonlyArray<RouterRole>,
  ) {
    const roleNames = new Set<string>(roles.map((role) => role.name));
    const listed = (yield* ports.topics).filter((topic) => roleNames.has(topic.role));
    const bounded = boundTopics(listed.map((topic) => ({ ...topic, recent: [] })));
    return yield* Effect.forEach(
      bounded,
      (topic) =>
        ports.recentMessages(topic.threadId).pipe(Effect.map((recent) => ({ ...topic, recent }))),
      { concurrency: 4 },
    );
  });

  const searchHits = Effect.fn("ForkRouter.searchHits")(function* (
    keywords: ReadonlyArray<string>,
  ) {
    const hits = new Map<ThreadId, number>();
    const perWord = yield* Effect.forEach(keywords, (word) => ports.searchMessages(word), {
      concurrency: 3,
    });
    for (const threadIds of perWord) {
      for (const threadId of new Set(threadIds)) hits.set(threadId, (hits.get(threadId) ?? 0) + 1);
    }
    return hits;
  });

  const preview: ForkRouterShape["preview"] = Effect.fn("ForkRouter.preview")(function* (input) {
    const threshold = yield* ports.threshold;
    if (input.replyTo !== undefined) {
      const thread = yield* ports.threadInfo(input.replyTo.threadId);
      if (thread === null || thread.archived) {
        return yield* routerError(`Topic ${input.replyTo.threadId} is not open.`);
      }
      return {
        decision: "route",
        method: "explicit",
        confidence: 1,
        threshold,
        candidates: [
          {
            role: thread.role,
            target: { type: "thread", threadId: thread.threadId },
            title: thread.title,
            projectTitle: thread.projectTitle,
            confidence: 1,
          },
        ],
        reason: { code: "reply" },
      } satisfies ForkRouterPreviewResult;
    }
    const roles = yield* ports.roles;
    if (roles.length === 0) {
      return {
        decision: "unavailable",
        method: "classifier",
        confidence: 0,
        threshold,
        candidates: [],
        reason: { code: "no_roles" },
      } satisfies ForkRouterPreviewResult;
    }
    const topics = yield* loadTopics(roles);
    const keywords = searchKeywords(input.text);
    const ranking = Effect.map(searchHits(keywords), (hits) =>
      lexicalScores({
        message: input.text,
        roles,
        topics,
        searchHits: hits,
        keywordCount: keywords.length,
      }),
    );
    const quoted = findQuotedTopic(input.text, topics);
    if (quoted !== undefined && input.role !== undefined && quoted.role !== input.role) {
      // A quote names the topic, but switching role is still the user's call.
      const scores = yield* ranking;
      return {
        decision: "choose",
        method: "explicit",
        confidence: 1,
        threshold,
        candidates: choiceCandidates({
          roles,
          topics,
          scores,
          pick: { role: quoted.role, topic: quoted, confidence: 1 },
        }),
        reason: { code: "quote_other_role", role: quoted.role, otherRole: input.role },
      } satisfies ForkRouterPreviewResult;
    }
    if (quoted !== undefined) {
      return {
        decision: "route",
        method: "explicit",
        confidence: 1,
        threshold,
        candidates: [
          {
            role: quoted.role,
            target: { type: "thread", threadId: quoted.threadId },
            title: quoted.title,
            projectTitle: quoted.projectTitle,
            confidence: 1,
          },
        ],
        reason: { code: "quote", role: quoted.role, topic: quoted.title },
      } satisfies ForkRouterPreviewResult;
    }
    const scores = yield* ranking;
    const prompt = buildClassifierPrompt({ message: input.text, roles, topics });
    const generated = yield* ports.generate(prompt.prompt).pipe(
      Effect.timeoutOrElse({
        duration: GENERATION_TIMEOUT,
        orElse: () => Effect.fail(routerError("The text generation model did not answer in time.")),
      }),
      Effect.result,
    );
    const reply =
      generated._tag === "Success" ? parseClassifierReply(generated.success) : undefined;
    if (reply !== undefined) {
      return {
        method: "classifier",
        classifier: "model",
        threshold,
        ...decideFromModel({
          reply,
          prompt,
          roles,
          topics,
          scores,
          threshold,
          roleHint: input.role,
        }),
      } satisfies ForkRouterPreviewResult;
    }
    // Explicit degradation: without a model's answer, words rank the topics and the user picks.
    const candidates = choiceCandidates({ roles, topics, scores });
    return {
      decision: "choose",
      method: "classifier",
      classifier: "lexical",
      confidence: candidates[0]?.confidence ?? 0,
      threshold,
      candidates,
      reason:
        generated._tag === "Failure"
          ? { code: "model_failed", detail: generated.failure.message }
          : { code: "model_unreadable" },
    } satisfies ForkRouterPreviewResult;
  });

  /** Sends to an existing topic or starts a new one; returns where the message went. */
  const deliver = Effect.fn("ForkRouter.deliver")(function* (input: {
    readonly target: ForkRouterTarget;
    readonly text: string;
    readonly messageId: MessageId;
    readonly newThreadKey: string;
  }) {
    if (input.target.type === "thread") {
      const thread = yield* ports.threadInfo(input.target.threadId);
      if (thread === null || thread.archived) {
        return yield* routerError(`Topic ${input.target.threadId} is not open.`);
      }
      yield* ports.sendToThread({
        threadId: thread.threadId,
        projectId: thread.projectId,
        messageId: input.messageId,
        text: input.text,
      });
      return { threadId: thread.threadId, role: thread.role, createdThread: false };
    }
    const { role: roleName, projectId } = input.target;
    const role = (yield* ports.roles).find((candidate) => candidate.name === roleName);
    if (role === undefined) return yield* routerError(`No agent role "${roleName}".`);
    if (!role.projects.some((project) => project.id === projectId)) {
      return yield* routerError(`Role "${roleName}" does not cover project ${projectId}.`);
    }
    const threadId = ThreadId.make(`${ROUTER_THREAD_ID_PREFIX}${input.newThreadKey}`);
    yield* ports.createTopic({
      threadId,
      role: role.name,
      projectId,
      messageId: input.messageId,
      text: input.text,
    });
    return { threadId, role: role.name, createdThread: true };
  });

  // Delivery command ids derive from the message id, so the orchestrator's command receipts replay a
  // retry after a crash between delivery and the ledger write instead of sending again.
  const send: ForkRouterShape["send"] = Effect.fn("ForkRouter.send")(function* (input) {
    const messageId = input.messageId ?? MessageId.make(`message:router:${yield* ports.randomId}`);
    return yield* deliveryLock.withPermits(1)(sendOnce(input, messageId));
  });

  const sendOnce = Effect.fn("ForkRouter.sendOnce")(function* (
    input: ForkRouterSendInput,
    messageId: MessageId,
  ) {
    const ledger = yield* ports.readLedger;
    const earlier = ledger.find(
      (entry) => entry.kind === "routed" && entry.messageId === messageId,
    );
    if (earlier?.kind === "routed") {
      return { threadId: earlier.threadId, messageId, createdThread: earlier.createdThread };
    }
    const delivered = yield* deliver({
      target: input.target,
      text: input.text,
      messageId,
      newThreadKey: messageId,
    });
    yield* ports.appendLedger({
      kind: "routed",
      at: yield* nowIso,
      messageId,
      threadId: delivered.threadId,
      role: delivered.role,
      routing: input.routing,
      createdThread: delivered.createdThread,
    });
    return { threadId: delivered.threadId, messageId, createdThread: delivered.createdThread };
  });

  const move: ForkRouterShape["move"] = (input) => deliveryLock.withPermits(1)(moveOnce(input));

  const moveOnce = Effect.fn("ForkRouter.move")(function* (input: ForkRouterMoveInput) {
    if (input.target.type === "thread" && input.target.threadId === input.threadId) {
      return yield* routerError("The message is already in that topic.");
    }
    const source = yield* ports.userMessage(input.threadId, input.messageId);
    if (source === null) {
      return yield* routerError(`Message ${input.messageId} is not a user message of this thread.`);
    }
    const earlier = (yield* ports.readLedger).find(
      (entry) =>
        entry.kind === "moved" &&
        entry.sourceThreadId === input.threadId &&
        entry.sourceMessageId === input.messageId,
    );
    if (earlier?.kind === "moved") {
      const sameTarget =
        input.target.type === "thread"
          ? input.target.threadId === earlier.targetThreadId
          : earlier.createdThread && earlier.role === input.target.role;
      // A retry of a recorded move gets its result back; a move elsewhere is a second move.
      if (sameTarget) {
        return {
          threadId: earlier.targetThreadId,
          messageId: earlier.targetMessageId,
          createdThread: earlier.createdThread,
          attachmentsLeft: source.attachments,
        };
      }
      return yield* routerError(
        `This message was already moved to thread ${earlier.targetThreadId}.`,
      );
    }
    // One source message moves once, so its ids are derived from it and a retry reuses them.
    const key = `${input.threadId}:${input.messageId}`;
    const messageId = MessageId.make(`message:router-move:${key}`);
    const delivered = yield* deliver({
      target: input.target,
      text: source.text,
      messageId,
      newThreadKey: `move:${key}`,
    });
    yield* ports.appendLedger({
      kind: "moved",
      at: yield* nowIso,
      sourceThreadId: input.threadId,
      sourceMessageId: input.messageId,
      targetThreadId: delivered.threadId,
      targetMessageId: messageId,
      role: delivered.role,
      createdThread: delivered.createdThread,
    });
    return {
      threadId: delivered.threadId,
      messageId,
      createdThread: delivered.createdThread,
      attachmentsLeft: source.attachments,
    };
  });

  const stats = Effect.fn("ForkRouter.stats")(function* (input: {
    readonly since?: string | undefined;
    readonly until?: string | undefined;
  }) {
    const sinceMs = yield* parseTime(input.since, "since");
    const untilMs = (yield* parseTime(input.until, "until")) ?? Date.parse(yield* nowIso);
    const inWindow = (at: string) => {
      const ms = Date.parse(at);
      return (sinceMs === null || ms >= sinceMs) && ms <= untilMs;
    };
    const ledger = yield* ports.readLedger;
    const routed = ledger.filter(
      (entry): entry is Extract<ForkRouterLedgerEntry, { kind: "routed" }> =>
        entry.kind === "routed" && inWindow(entry.at),
    );
    const moved = ledger.filter(
      (entry): entry is Extract<ForkRouterLedgerEntry, { kind: "moved" }> =>
        entry.kind === "moved" && inWindow(entry.at),
    );
    // A move counts against how its message was first routed, whenever that was.
    const routingOf = new Map(
      ledger.flatMap((entry) =>
        entry.kind === "routed" ? [[entry.messageId as string, entry.routing] as const] : [],
      ),
    );
    const classifierRouted = routed.filter((entry) => entry.routing.method === "classifier");
    const movedClassifierRouted = moved.filter(
      (entry) => routingOf.get(entry.sourceMessageId)?.method === "classifier",
    ).length;
    // Only role-bound threads are topics; the projection alone says who started each one.
    const topics = (yield* ports.threadsCreated({ sinceMs, untilMs })).filter(
      (thread) => thread.role !== null,
    );
    const routerCreated = topics.filter((thread) => thread.id.startsWith(ROUTER_THREAD_ID_PREFIX));
    const manual = topics
      .filter(
        (thread) =>
          !thread.id.startsWith(ROUTER_THREAD_ID_PREFIX) &&
          thread.createdBy === "user" &&
          (thread.creationSource === "web" || thread.creationSource === "mobile"),
      )
      .toSorted((left, right) => right.createdAtMs - left.createdAtMs);
    return {
      since: sinceMs === null ? null : isoOf(sinceMs),
      until: isoOf(untilMs),
      routed: {
        total: routed.length,
        explicit: routed.filter((entry) => entry.routing.method === "explicit").length,
        classifier: classifierRouted.length,
        choice: routed.filter((entry) => entry.routing.method === "choice").length,
        classifierModel: classifierRouted.filter((entry) => entry.routing.classifier === "model")
          .length,
      },
      moved: { total: moved.length, classifierRouted: movedClassifierRouted },
      classifierMoveRate:
        classifierRouted.length === 0 ? null : movedClassifierRouted / classifierRouted.length,
      threadsCreated: {
        router: routerCreated.length,
        manual: manual.length,
        manualThreadIds: manual.slice(0, MAX_MANUAL_THREAD_IDS).map((thread) => thread.id),
      },
    } satisfies ForkRouterStats;
  });

  const read: ForkRouterShape["read"] = Effect.fn("ForkRouter.read")(function* (input) {
    if (input.type === "stats") return { type: "stats", stats: yield* stats(input) } as const;
    const moves: ReadonlyArray<ForkRouterMove> = (yield* ports.readLedger).flatMap((entry) =>
      entry.kind === "moved" &&
      (entry.sourceThreadId === input.threadId || entry.targetThreadId === input.threadId)
        ? [
            {
              sourceThreadId: entry.sourceThreadId,
              sourceMessageId: entry.sourceMessageId,
              targetThreadId: entry.targetThreadId,
              targetMessageId: entry.targetMessageId,
              movedAt: entry.at,
            },
          ]
        : [],
    );
    return { type: "moves", moves } as const;
  });

  return { preview, send, move, read };
};
