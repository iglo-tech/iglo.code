import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import { answerFor, hasCardAnswer, cardsFor, changeDraft, emptyDraft } from "./botCards.logic";
import { resolveBotPreviewThreadRef } from "./botPreviewThread";
import { bot, card } from "../../../test/fixtures/botFixtures";

it("orders open cards by priority and recency, snoozed cards by wake time", () => {
  const cards = [
    card("done", { kind: "done" }),
    card("reply", { kind: "reply" }),
    card("older"),
    card("question", { kind: "question" }),
    card("newer", { updatedAt: 4 }),
    card("other", { botId: "other" }),
    card("later", { status: "later" }),
    card("late", { status: "later", kind: "blocker", snoozedUntil: 200 }),
    card("early", { status: "later", snoozedUntil: 100 }),
    card("stop", { kind: "blocker" }),
  ];
  expect(cardsFor(cards, "later", new Set([bot.id])).map((c) => c.id)).toEqual([
    "early",
    "late",
    "later",
  ]);
  expect(cardsFor(cards, "open", new Set([bot.id])).map((c) => c.id)).toEqual([
    "stop",
    "newer",
    "older",
    "question",
    "reply",
    "done",
  ]);
});
it("separates selection modes and attaches feedback to each quote", () => {
  const one = changeDraft(emptyDraft, { option: "pilot", mode: "single" });
  const two = changeDraft(one, { option: "all", mode: "multi" });
  expect(changeDraft(one, { option: "all", mode: "single" }).selectedOptionIds).toEqual(["all"]);
  expect(changeDraft(two, { option: "all", mode: "multi" })).toEqual(one);
  const draft = changeDraft(
    changeDraft(emptyDraft, {
      note: { id: "note", item: "note", label: "Note", comment: " Wait " },
    }),
    {
      note: { id: "all", item: "all", label: "All", comment: "No" },
    },
  );
  expect(answerFor(draft, "decision")).toEqual({ itemComments: { note: "Wait", all: "No" } });
  expect(answerFor(changeDraft(draft, { remove: "all" }), "done")).toEqual({
    itemComments: { note: "Wait" },
  });
  expect(answerFor(one, "done")).toEqual({ selectedOptionIds: ["pilot"] });
});
it("sends citations alone or before a general reply and only acknowledges empty Done and Reply cards", () => {
  const draft = {
    ...emptyDraft,
    notes: [
      { id: "1", source: "body", text: "First", comment: "Check" },
      { id: "2", source: "body", text: "Second", comment: "Disagree" },
    ],
  };
  const quotes = '> "First"\nCheck\n\n> "Second"\nDisagree';
  expect(hasCardAnswer(draft, "decision")).toBe(true);
  expect(answerFor(draft, "decision")).toEqual({ freeText: quotes });
  expect(answerFor({ ...draft, freeText: " Wait " }, "done")).toEqual({
    freeText: quotes + "\n\nWait",
  });
  expect(answerFor(emptyDraft, "done")).toEqual({ action: "ack" });
  expect(answerFor(emptyDraft, "done", true)).toEqual({});
  expect(hasCardAnswer(emptyDraft, "reply")).toBe(true);
  expect(answerFor(emptyDraft, "reply")).toEqual({ action: "ack" });
  expect(answerFor(emptyDraft, "reply", true)).toEqual({});
  expect(hasCardAnswer(emptyDraft, "reply", false, "single")).toBe(false);
  expect(answerFor(emptyDraft, "reply", false, "single")).toBeNull();
  expect(answerFor(emptyDraft, "question")).toBeNull();
});

it("resolves the active preview thread for bots, surfacing active worker previews", () => {
  const env = EnvironmentId.make("local");
  const cardRef = scopeThreadRef(env, ThreadId.make("thread-card"));
  const workerA = scopeThreadRef(env, ThreadId.make("thread-worker-a"));
  const workerB = scopeThreadRef(env, ThreadId.make("thread-worker-b"));
  const session = (threadId: string, updatedAt: string) => ({
    snapshot: null,
    sessions: {
      tab1: {
        threadId,
        tabId: "tab1",
        navStatus: { _tag: "Success" as const, url: "https://example.com", title: "Example" },
        canGoBack: false,
        canGoForward: false,
        updatedAt,
        runtime: "server" as const,
        reveal: true,
      },
    },
    suppressedTabIds: new Set<string>(),
    closingTabIds: new Set<string>(),
    activeTabId: "tab1",
    desktopOverlay: null,
    desktopByTabId: {},
    recentlySeenUrls: [],
    listLoaded: true,
    serverEpoch: "e1",
    serverRevision: 1,
  });

  // Falls back to selected card when no preview is active.
  expect(
    resolveBotPreviewThreadRef({
      cardThreadRef: cardRef,
      workerThreadRefs: [workerA],
      activePreviewSessions: {},
      rightPanelByThreadKey: {},
      miniPlayerByThreadKey: {},
    }),
  ).toEqual(cardRef);

  // Surfaces a worker thread with a live browser preview even when another card is selected.
  expect(
    resolveBotPreviewThreadRef({
      cardThreadRef: cardRef,
      workerThreadRefs: [workerA, workerB],
      activePreviewSessions: {
        [scopedThreadKey(workerA)]: session(workerA.threadId, "2026-01-01T00:00:01Z"),
        [scopedThreadKey(workerB)]: session(workerB.threadId, "2026-01-01T00:00:05Z"),
      },
      rightPanelByThreadKey: {},
      miniPlayerByThreadKey: {},
    }),
  ).toEqual(workerB);

  // Keeps selected card when it has an open right panel itself.
  expect(
    resolveBotPreviewThreadRef({
      cardThreadRef: cardRef,
      workerThreadRefs: [workerB],
      activePreviewSessions: {
        [scopedThreadKey(workerB)]: session(workerB.threadId, "2026-01-01T00:00:05Z"),
      },
      rightPanelByThreadKey: {
        [scopedThreadKey(cardRef)]: {
          isOpen: true,
          activeSurfaceId: "browser:tab0",
          surfaces: [{ id: "browser:tab0", kind: "preview", resourceId: "tab0" }],
        },
      },
      miniPlayerByThreadKey: {},
    }),
  ).toEqual(cardRef);

  // Falls back to latest worker thread when inbox has no cards.
  expect(
    resolveBotPreviewThreadRef({
      cardThreadRef: null,
      workerThreadRefs: [workerA],
      activePreviewSessions: {},
      rightPanelByThreadKey: {},
      miniPlayerByThreadKey: {},
    }),
  ).toEqual(workerA);
});
