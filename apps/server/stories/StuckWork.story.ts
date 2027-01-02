import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { isStuckSetupCard } from "@t3tools/contracts/bots";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import { limitRecoveryCommand } from "../src/orchestration-v2/usageLimitRecovery.ts";
import { projectionOf } from "../testkit/story/ThreadCommands.ts";
import { bot as bots } from "../testkit/Bots.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const story = Story.make({ name: "stuck-work", continueThreadsAfterServerUpdate: true });

// The start check ends its 8-second step before the 15 silent minutes begin.
const UNTIL_STALLED = "908 seconds";

/** The provider accepts the stop but sends nothing more, as a frozen process does. */
const stopsWithoutAnswer = (threadId: ThreadId) => [
  Story.call(Provider.interruptTurn, { threadId }),
  Story.succeed(Provider.interruptTurn),
  Story.advance("10 seconds"),
  // The released run asks once more, and a frozen process leaves that unanswered too.
  Story.call(Provider.interruptTurn, { threadId }),
  Story.advance("15 seconds"),
];

const stops = (threadId: ThreadId) => [
  Story.call(Provider.interruptTurn, { threadId }),
  Story.succeed(Provider.interruptTurn),
  Story.emit(Provider.noWait(Provider.turnInterrupted(threadId))),
];

const stalledTwice = (threadId: ThreadId) => [
  Story.projection(threadId, (p) => {
    const failure = latestRootProviderFailure(p.runs.at(-1)!, p.turnItems);
    assert.equal(failure?.code, "provider_stalled");
    assert.equal(p.runs.at(-1)?.stallRetryOfRunId, p.runs[0]?.id);
  }),
  // Nothing is left to start on its own, however long the thread waits.
  Story.advance("2 hours"),
  Story.runs(threadId, ["failed", "failed"]),
];

describe("Spec: Stuck Work", () => {
  it.effect("retries a silent turn once on the same model, then leaves it failed", () => {
    const thread = Thread.ref("stuck-silent");
    return story(
      Story.runningTurn(thread, "fix the parser"),
      Story.emit(Provider.assistantMessage(thread, "Looking into it")),
      Story.advance("15 minutes"),
      Story.runs(thread, ["running"]),
      Story.advance("8 seconds"),
      stops(thread),
      Story.runs(thread, ["failed", "running"]),
      Story.turnStarts(thread, /git status and log, open and merged pull requests/),
      Story.advance(UNTIL_STALLED),
      stopsWithoutAnswer(thread),
      stalledTwice(thread),
    );
  });

  it.effect("retries a provider that falls silent while it writes a command", () => {
    const thread = Thread.ref("stuck-writing");
    const build = { id: "build", command: "make" } as const;
    return story(
      Story.runningTurn(thread, "fix the parser"),
      Story.emit(Provider.commandItem(thread, { ...build, inputStreaming: true })),
      Story.emit(Provider.commandItem(thread, build)),
      Story.advance("3 hours"),
      Story.runs(thread, ["running"]),
      Story.emit(Provider.commandItem(thread, { ...build, status: "completed" })),
      Story.emit(
        Provider.commandItem(thread, { id: "test", command: "make t", inputStreaming: true }),
      ),
      Story.advance(UNTIL_STALLED),
      stops(thread),
      Story.runs(thread, ["failed", "running"]),
      Story.turnStarts(thread, /git status and log, open and merged pull requests/),
      Story.emit(Provider.turnCompleted(thread)),
    );
  });

  it.effect("sends the request again when the silent turn never answered it", () => {
    const thread = Thread.ref("stuck-unanswered");
    return story(
      Story.runningTurn(thread, "fix the parser"),
      Story.advance(UNTIL_STALLED),
      stopsWithoutAnswer(thread),
      Story.turnStarts(thread, /User message:\nfix the parser$|^fix the parser$/),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["failed", "completed"]),
    );
  });

  it.effect("retries a turn that the provider never starts once", () => {
    const thread = Thread.ref("stuck-start");
    return story(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "fix the parser")),
      Story.call(Provider.startTurn, { threadId: thread, text: "fix the parser" }),
      Story.advance("130 seconds"),
      Story.call(Provider.startTurn, { threadId: thread, text: /fix the parser$/ }),
      Story.advance("130 seconds"),
      stalledTwice(thread),
    );
  });

  it.effect("lets a provider take its time to open a session", () => {
    const thread = Thread.ref("stuck-opening");
    return Story.make({
      name: "stuck-opening",
      providers: { codex: { driver: "codex", opensOnFirstTurn: true } },
    })(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "fix the parser")),
      Story.call(Provider.startTurn, { threadId: thread, text: "fix the parser" }),
      Story.advance("5 minutes"),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(thread)),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed"]),
    );
  });

  it.effect("waits for a running tool and for an answer from the user", () => {
    const thread = Thread.ref("stuck-healthy");
    return story(
      Story.runningTurn(thread, "fix the parser"),
      Story.emit(Provider.commandItem(thread, { id: "build", command: "make" })),
      Story.advance("3 hours"),
      Story.emit(
        Provider.commandItem(thread, { id: "build", command: "make", status: "completed" }),
      ),
      Story.emit(Provider.approvalRequest(thread, { id: "approve" })),
      Story.advance("3 hours"),
      Story.runs(thread, ["running"]),
      Story.emit(Provider.turnCompleted(thread)),
    );
  });

  it.effect("gives no second retry to a retry that a server restart cut short", () => {
    const thread = Thread.ref("stuck-restart");
    return story(
      Story.runningTurn(thread, "fix the parser"),
      Story.advance(UNTIL_STALLED),
      stops(thread),
      Story.turnStarts(thread, /User message:\nfix the parser$|^fix the parser$/),
      Story.reconcile("startup"),
      Story.turnStarts(thread),
      Story.advance(UNTIL_STALLED),
      stops(thread),
      Story.advance("2 hours"),
      Story.runs(thread, ["failed", "cancelled", "failed"]),
    );
  });

  it.effect("keeps queued messages behind the retry and sends them after it", () => {
    const thread = Thread.ref("stuck-queue");
    return story(
      Story.runningTurn(thread, "fix the parser"),
      Story.when(Thread.queue(thread, "then write docs")),
      Story.advance(UNTIL_STALLED),
      stops(thread),
      Story.turnStarts(thread, /User message:\nfix the parser$|^fix the parser$/),
      Story.emit(Provider.turnCompleted(thread)),
      Story.turnStarts(thread, "then write docs"),
      Story.emit(Provider.turnCompleted(thread)),
    );
  });
});

/** What the usage-limit worker sends: first it arms the resume, then it resumes after the reset. */
const recoverFromLimit = (thread: ThreadId, autoResume: boolean, snooze = false) =>
  Story.when({
    _tag: "CommandBuilder",
    label: autoResume ? "arm resume at reset" : "resume at reset",
    threadId: thread,
    build: Effect.fn("Story.limitRecovery")(function* (ctx, threadId) {
      const shell = ProjectionStore.threadShellFromProjection(
        yield* projectionOf(ctx.orchestrator, threadId),
      );
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const command = limitRecoveryCommand(shell, autoResume, now, snooze);
      assert.isNotNull(command);
      return command.type === "thread.metadata.update"
        ? { ...command, automaticLimitRecovery: true as const }
        : command;
    }),
  });

describe("Spec: Stuck Work Cards", () => {
  const ownerOptions = {
    name: "stuck-cards",
    continueThreadsAfterServerUpdate: true,
    ownerCards: true,
    autoResumeLimitedThreads: true,
    providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
  } as const;
  const ownerStory = Story.make(ownerOptions);
  const otherModel = { instanceId: ProviderInstanceId.make("claude"), model: "other-model" };
  const bot = { botId: bots.id, brief: "" };
  const botTurn = (thread: ThreadId) => [
    Story.when(Thread.create(thread, { title: "Fix the parser", bot })),
    Story.when(Thread.send(thread, "fix the parser")),
    ...Story.turnStarts(thread, "fix the parser"),
  ];
  const statuses = (...expected: ReadonlyArray<string>) =>
    Story.cards((cards) =>
      assert.deepEqual(
        cards.toSorted((a, b) => a.createdAt - b.createdAt).map(({ status }) => status),
        expected,
      ),
    );
  const loginFailed = (thread: ThreadId) =>
    Story.emit(
      Provider.turnFailed(thread, {
        class: "permission_error",
        message: "401 token sk-secret rejected",
      }),
    );
  const retries = /git status and log, open and merged pull requests/;

  it.effect("posts one card once the retry of a silent turn is silent too", () => {
    const thread = Thread.ref("cards-silent");
    return ownerStory(
      botTurn(thread),
      Story.emit(
        Provider.commandItem(thread, { id: "test", command: "make", status: "completed" }),
      ),
      Story.advance(UNTIL_STALLED),
      stops(thread),
      Story.turnStarts(thread, retries),
      Story.advance("2 minutes"),
      statuses(),
      Story.advance("783 seconds"),
      stops(thread),
      Story.advance("2 minutes"),
      Story.cards((cards) => {
        assert.lengthOf(cards, 1);
        const [card] = cards;
        assert.equal(card?.kind, "blocker");
        assert.equal(card?.title, "Work stopped: Fix the parser");
        assert.match(card!.body, /test-model stopped responding.*stood still since/);
        assert.match(card!.body, /ran 1 command\./);
        assert.match(card!.body, /tried once more on the same model/);
      }),
      // Neither time nor a restart posts it again or retries again.
      Story.advance("3 hours"),
      Story.reconcile("startup"),
      Story.advance("3 hours"),
      statuses("open"),
      Story.runs(thread, ["failed", "failed"]),
    );
  });

  it.effect.each(["the same model", "another model"] as const)(
    "Retry continues the work on %s and closes the card",
    (choice) => {
      const thread = Thread.ref("cards-answer");
      const other = choice === "another model";
      return ownerStory(
        botTurn(thread),
        loginFailed(thread),
        Story.advance("2 minutes"),
        Story.cards(([card]) => {
          assert.match(card!.body, /refused test-model/);
          assert.notMatch(card!.body, /sk-secret|401/);
        }),
        Story.retryCard(thread, other ? otherModel : undefined),
        Story.turnStarts(thread, undefined, other ? { model: otherModel.model } : {}),
        // A second device presses it too.
        Story.retryCard(thread),
        Story.emit(Provider.turnCompleted(thread)),
        Story.advance("2 hours"),
        statuses("answered"),
        Story.runs(thread, ["failed", "completed"]),
      );
    },
  );

  it.effect(
    "closes the card when the work goes on without it, and a late Retry does nothing",
    () => {
      const thread = Thread.ref("cards-recovered");
      return ownerStory(
        botTurn(thread),
        loginFailed(thread),
        Story.advance("2 minutes"),
        statuses("open"),
        Story.when(Thread.send(thread, "try now")),
        Story.turnStarts(thread),
        statuses("dismissed"),
        Story.retryCard(thread),
        Story.emit(Provider.turnCompleted(thread)),
        Story.retryCard(thread),
        Story.runs(thread, ["failed", "completed"]),
        statuses("dismissed"),
      );
    },
  );

  it.effect(
    "says at once how long a usage limit holds the work, and closes when it resumes",
    () => {
      const thread = Thread.ref("cards-limit");
      return ownerStory(
        botTurn(thread),
        Story.emit(
          Provider.turnFailed(thread, {
            class: "usage_limit",
            code: "usage_limit",
            message: "Usage limit reached",
            resetInMs: 60 * 60_000,
          }),
        ),
        Story.cards((cards) => {
          assert.lengthOf(cards, 1);
          assert.equal(cards[0]?.title, "Paused by a usage limit: Fix the parser");
          assert.match(cards[0]!.body, /continues by itself after 1 January at \d\d:/);
        }),
        Story.reconcile("startup"),
        Story.advance("30 minutes"),
        statuses("open"),
        recoverFromLimit(thread, true),
        Story.advance("31 minutes"),
        recoverFromLimit(thread, false),
        Story.turnStarts(thread, /Continue where you left off/),
        statuses("dismissed"),
        Story.emit(Provider.turnCompleted(thread)),
        statuses("dismissed"),
      );
    },
  );

  it.effect("does not promise that limited work continues while its provider is turned off", () => {
    const parent = Thread.ref("cards-off-parent");
    const child = Thread.ref("cards-off-child");
    return ownerStory(
      botTurn(parent),
      Story.when(Thread.delegate(parent, "Do it", { as: child })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(
        Provider.turnFailed(child, {
          class: "usage_limit",
          code: "usage_limit",
          message: "Usage limit reached",
          resetInMs: 5 * 60 * 60_000,
        }),
      ),
      Story.cards(([card]) => assert.match(card!.title, /^Paused by a usage limit/)),
      recoverFromLimit(child, true, true),
      Story.projection(child, ({ thread }) => assert.isNotNull(thread.snoozedUntil)),
      Story.switchProvider("codex", false),
      Story.advance("2 minutes"),
      Story.cards((cards) => {
        assert.lengthOf(cards, 1);
        assert.match(cards[0]!.title, /^Work stopped/);
        assert.match(cards[0]!.body, /turned off in settings/);
        assert.notMatch(cards[0]!.body, /continues by itself/);
      }),
      Story.switchProvider("codex", true),
      Story.advance("2 minutes"),
      Story.cards((cards) => {
        assert.lengthOf(cards, 1);
        assert.match(cards[0]!.body, /continues by itself/);
      }),
    );
  });

  it.effect("limited work that only sleeps until the reset gets its card then", () => {
    const thread = Thread.ref("cards-limit-snoozed");
    return Story.make({ ...ownerOptions, autoResumeLimitedThreads: false })(
      botTurn(thread),
      Story.emit(
        Provider.turnFailed(thread, {
          class: "usage_limit",
          code: "usage_limit",
          message: "Usage limit reached",
          resetInMs: 60 * 60_000,
        }),
      ),
      recoverFromLimit(thread, false, true),
      Story.advance("50 minutes"),
      statuses(),
      Story.advance("15 minutes"),
      statuses("open"),
    );
  });

  it.effect("posts one card for a turn that never starts", () => {
    const thread = Thread.ref("cards-start");
    return ownerStory(
      Story.when(Thread.create(thread, { title: "Fix the parser", bot })),
      Story.when(Thread.send(thread, "fix the parser")),
      Story.call(Provider.startTurn, { threadId: thread }),
      Story.advance("130 seconds"),
      Story.call(Provider.startTurn, { threadId: thread }),
      Story.advance("200 seconds"),
      statuses("open"),
      Story.advance("2 hours"),
      statuses("open"),
      Story.runs(thread, ["failed", "failed"]),
    );
  });

  it.effect("posts nothing for a long tool call or an open question, and asks once", () => {
    const thread = Thread.ref("cards-healthy");
    return ownerStory(
      botTurn(thread),
      Story.emit(Provider.commandItem(thread, { id: "build", command: "make" })),
      Story.advance("59 minutes"),
      Story.runs(thread, ["running"]),
      Story.advance("2 hours"),
      Story.runs(thread, ["running", "queued"]),
      // It ended before the thread read the question.
      Story.emit(
        Provider.commandItem(thread, { id: "build", command: "make", status: "completed" }),
      ),
      Story.runs(thread, ["running", "cancelled"]),
      Story.emit(Provider.userInputRequest(thread, { id: "which" })),
      Story.advance("5 hours"),
      statuses(),
      Story.runs(thread, ["running", "cancelled"]),
    );
  });

  it.effect("a restart in the middle of a turn posts nothing and starts a new silence", () => {
    const thread = Thread.ref("cards-restart");
    return ownerStory(
      botTurn(thread),
      Story.advance("14 minutes"),
      Story.reconcile("startup"),
      Story.turnStarts(thread),
      Story.advance("14 minutes"),
      Story.runs(thread, ["cancelled", "running"]),
      Story.emit(Provider.turnCompleted(thread)),
      Story.advance("10 minutes"),
      statuses(),
    );
  });

  it.effect("a restart before the card was due still posts it once", () => {
    const thread = Thread.ref("cards-restart-due");
    return ownerStory(
      botTurn(thread),
      loginFailed(thread),
      statuses(),
      Story.reconcile("startup"),
      Story.advance("2 minutes"),
      statuses("open"),
    );
  });

  it.effect("tells the parent of a stuck task once and delivers the result after Retry", () => {
    const parent = Thread.ref("cards-parent");
    const child = Thread.ref("cards-child");
    return ownerStory(
      botTurn(parent),
      Story.when(Thread.delegate(parent, "Do it", { as: child })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
      loginFailed(child),
      Story.advance("2 minutes"),
      Story.turnStarts(parent, /waits for the owner.*Do not redo its work/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("3 hours"),
      statuses("open"),
      Story.projection(parent, ({ runs, subagents }) => {
        assert.lengthOf(runs, 2);
        assert.isNull(subagents[0]!.result);
      }),
      Story.retryCard(child),
      Story.turnStarts(child),
      Story.emit(Provider.assistantMessage(child, "CHILD_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /CHILD_DONE/),
      Story.emit(Provider.turnCompleted(parent)),
      statuses("answered"),
    );
  });

  it.effect("a dismissed card ends the stuck task as failed", () => {
    const parent = Thread.ref("cards-dismissed-parent");
    const child = Thread.ref("cards-dismissed-child");
    return ownerStory(
      botTurn(parent),
      Story.when(Thread.delegate(parent, "Do it", { as: child })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
      loginFailed(child),
      Story.advance("2 minutes"),
      Story.turnStarts(parent, /waits for the owner/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.dismissCard(child),
      Story.advance("2 minutes"),
      Story.turnStarts(parent, /failed/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, ({ subagents }) => assert.equal(subagents[0]!.status, "failed")),
      statuses("dismissed"),
    );
  });

  it.effect(
    "a linked machine's card is about the thread here, and dismissing it ends the work",
    () => {
      const thread = Thread.ref("cards-linked");
      return ownerStory(
        Story.when(
          Thread.create(thread, {
            title: "Run the suite",
            delegatedFrom: {
              environmentId: EnvironmentId.make("laptop"),
              threadId: Thread.ref("laptop-parent"),
              title: "Parent",
              botId: bots.id,
            },
          }),
        ),
        Story.when(Thread.send(thread, "run it")),
        Story.turnStarts(thread, "run it"),
        loginFailed(thread),
        // Finished delegated threads settle at once, which must wait for the owner here.
        Story.when(Thread.autoSettle(thread)),
        Story.rejected("OrchestratorDispatchError", /waiting for its bot's owner/),
        Story.advance("2 minutes"),
        Story.cards((cards) => {
          assert.deepEqual(
            cards.map(({ threadId, title, status }) => ({ threadId, title, status })),
            [{ threadId: thread, title: "Work stopped: Run the suite", status: "open" }],
          );
        }),
        Story.dismissCard(thread),
        Story.advance("2 minutes"),
        Story.projection(thread, (p) => assert.equal(p.thread.settledOverride, "settled")),
      );
    },
  );

  it.effect("only its owner or newer work ends a card, not a snooze or automatic settling", () => {
    const parent = Thread.ref("cards-kept-parent");
    const child = Thread.ref("cards-kept-child");
    const keepsOpen = (thread: ThreadId) => [
      Story.when(Thread.autoSettle(thread)),
      Story.rejected("OrchestratorDispatchError", /waiting for its bot's owner/),
    ];
    return ownerStory(
      botTurn(parent),
      Story.when(Thread.delegate(parent, "Do it", { as: child })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
      loginFailed(child),
      Story.advance("2 minutes"),
      Story.turnStarts(parent, /waits for the owner/),
      Story.emit(Provider.turnCompleted(parent)),
      keepsOpen(parent),
      keepsOpen(child),
      Story.when(Thread.snooze(child, "1970-01-01T05:00:00.000Z")),
      Story.advance("2 minutes"),
      statuses("open"),
      Story.advance("6 hours"),
      statuses("open"),
      Story.projection(parent, ({ subagents }) => assert.isNull(subagents[0]!.result)),
    );
  });

  it.effect("a card dismissed during a restart still ends work that failed days ago", () => {
    const thread = Thread.ref("cards-dismissed-down");
    return ownerStory(
      botTurn(thread),
      loginFailed(thread),
      Story.advance("2 minutes"),
      Array.from({ length: 4 }, () => Story.advance("7 hours")),
      Story.dismissCard(thread),
      Story.reconcile("startup"),
      Story.advance("2 minutes"),
      Story.projection(thread, (p) => assert.equal(p.thread.settledOverride, "settled")),
    );
  });

  it.effect("a parent that read its stuck task still gets the result after Retry", () => {
    const parent = Thread.ref("cards-read-parent");
    const child = Thread.ref("cards-read-child");
    return ownerStory(
      botTurn(parent),
      Story.when(Thread.delegate(parent, "Do it", { as: child })),
      Story.turnStarts(child),
      loginFailed(child),
      Story.when(Thread.acknowledgeDelegated(parent, child)),
      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("2 minutes"),
      Story.turnStarts(parent, /waits for the owner/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.retryCard(child),
      Story.turnStarts(child, retries),
      Story.emit(Provider.assistantMessage(child, "Parser fixed")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /Parser fixed/),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect("Retry repeats a failed workspace setup, and each failure gets its own card", () => {
    const thread = Thread.ref("cards-setup");
    return ownerStory(
      Story.when(Thread.create(thread, { title: "Fix the parser", bot })),
      Story.when(Thread.sendPreparing(thread, "fix the parser")),
      Story.when(Thread.endPreparation(thread, "failed")),
      Story.advance("2 minutes"),
      Story.cards(([card]) => {
        assert.match(card!.body, /^The folder for this work could not be prepared\./);
        assert.notMatch(card!.body, /model|invalid reference/);
        assert.isTrue(isStuckSetupCard(card!));
      }),
      Story.retryCard(thread),
      Story.runs(thread, ["preparing"]),
      Story.advance("1 minute"),
      Story.when(Thread.endPreparation(thread, "failed")),
      Story.advance("2 minutes"),
      statuses("answered", "open"),
      Story.retryCard(thread),
      Story.when(Thread.endPreparation(thread, "ready")),
      Story.turnStarts(thread, "fix the parser"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed"]),
      statuses("answered", "answered"),
    );
  });

  it.effect.each(["a failure", "a usage limit"] as const)(
    "a parent that cancels a task stopped by %s ends it and its card",
    (cause) => {
      const parent = Thread.ref("cards-cancel-parent");
      const child = Thread.ref("cards-cancel-child");
      return ownerStory(
        botTurn(parent),
        Story.when(Thread.delegate(parent, "Do it", { as: child })),
        Story.turnStarts(child),
        cause === "a failure"
          ? loginFailed(child)
          : [
              Story.emit(
                Provider.turnFailed(child, {
                  class: "usage_limit",
                  code: "usage_limit",
                  message: "Usage limit reached",
                  resetInMs: 5 * 60 * 60_000,
                }),
              ),
              recoverFromLimit(child, true),
            ],
        Story.advance("2 minutes"),
        statuses("open"),
        cause === "a failure"
          ? [
              Story.call(Provider.steerTurn, { threadId: parent }),
              Story.succeed(Provider.steerTurn),
            ]
          : [],
        Story.when(Thread.cancelTask(parent, child)),
        Story.projection(parent, ({ subagents }) => assert.equal(subagents[0]!.status, "failed")),
        Story.advance("2 minutes"),
        statuses("dismissed"),
        Story.runs(child, ["failed"]),
      );
    },
  );

  it.effect("a Stop pressed while a silent turn is being stopped leaves no card", () => {
    const thread = Thread.ref("cards-stopped");
    return ownerStory(
      botTurn(thread),
      Story.advance(UNTIL_STALLED),
      Story.call(Provider.interruptTurn, { threadId: thread }),
      Story.when(Thread.stop(thread)),
      Story.advance("1 minute"),
      Story.advance("2 hours"),
      Story.runs(thread, ["failed"]),
      statuses(),
    );
  });

  it.effect("shows a usage limit at once, even while a delegated task still works", () => {
    const parent = Thread.ref("cards-limited-parent");
    const child = Thread.ref("cards-limited-child");
    return ownerStory(
      botTurn(parent),
      Story.when(Thread.delegate(parent, "Do it", { as: child })),
      Story.turnStarts(child),
      Story.emit(
        Provider.turnFailed(parent, {
          class: "usage_limit",
          code: "usage_limit",
          message: "Usage limit reached",
          resetInMs: 60 * 60_000,
        }),
      ),
      statuses("open"),
      Story.emit(Provider.turnCompleted(child)),
      statuses("open"),
    );
  });

  it.effect("a failed thread waits for its delegated task before it asks its owner", () => {
    const parent = Thread.ref("cards-busy-parent");
    const child = Thread.ref("cards-busy-child");
    return ownerStory(
      botTurn(parent),
      Story.when(Thread.delegate(parent, "Do it", { as: child })),
      Story.turnStarts(child),
      loginFailed(parent),
      Story.advance("10 minutes"),
      statuses(),
      Story.emit(Provider.assistantMessage(child, "CHILD_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /CHILD_DONE/),
      loginFailed(parent),
      Story.advance("2 minutes"),
      statuses("open"),
    );
  });

  it.effect("asks nothing about a dev server that outlives its turn", () => {
    const thread = Thread.ref("cards-dev-server");
    return ownerStory(
      botTurn(thread),
      Story.emit(Provider.commandItem(thread, { id: "dev", command: "npm run dev" })),
      Story.emit(Provider.turnCompleted(thread)),
      Story.advance("2 hours"),
      Story.runs(thread, ["completed"]),
    );
  });

  it.effect("a machine that stays unreachable gets one card, which closes when it answers", () => {
    const parent = Thread.ref("cards-unreachable");
    return ownerStory(
      botTurn(parent),
      Story.when(
        Thread.delegate(parent, "Do it", {
          remoteChild: {
            environmentId: EnvironmentId.make("box"),
            threadId: Thread.ref("remote"),
            label: "Box",
          },
        }),
      ),
      Story.emit(Provider.turnCompleted(parent)),
      // Asleep for a while is nothing to report.
      Story.when(Thread.remoteReachability(parent, false)),
      Story.advance("50 minutes"),
      Story.when(Thread.remoteReachability(parent, true)),
      Story.advance("2 hours"),
      statuses(),
      Story.when(Thread.remoteReachability(parent, false)),
      Story.advance("61 minutes"),
      Story.cards((cards) => {
        assert.lengthOf(cards, 1);
        assert.equal(cards[0]?.title, "No answer from Box");
      }),
      Story.reconcile("startup"),
      Story.advance("2 hours"),
      statuses("open"),
      Story.when(Thread.remoteReachability(parent, true)),
      statuses("dismissed"),
    );
  });
});
