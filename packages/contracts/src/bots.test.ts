import { describe, expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { BotCardRecord, CardsResult, ListResult, PostInput, ThreadsResult } from "./bots.ts";

const baseCard = {
  id: "card-1",
  botId: "bot-1",
  environmentId: "env-1",
  threadId: "thread-1",
  dedupeKey: null,
  kind: "reply",
  title: "Status update",
  body: "All checks passed.",
  items: [],
  selectionMode: "none",
  status: "open",
  answer: null,
  enrichments: [],
  createdAt: 1,
  updatedAt: 2,
};

const cardsExitCodec = Schema.toCodecJson(Schema.Exit(CardsResult, Schema.Never, Schema.Never));
const decodeCardsExit = Schema.decodeUnknownSync(cardsExitCodec);
const encodeCardsExit = Schema.encodeSync(cardsExitCodec);
const decodePostInput = Schema.decodeUnknownSync(PostInput);
const decodeCardRecord = Schema.decodeUnknownSync(BotCardRecord);
const decodeListResult = Schema.decodeUnknownSync(ListResult);
const decodeThreadsResult = Schema.decodeUnknownSync(ThreadsResult);

describe("bots contracts forward compatibility", () => {
  it("decodes unknown future card kinds as reply while keeping PostInput strict", () => {
    const wire = {
      version: 5,
      cards: [
        { ...baseCard, id: "known", kind: "reply" },
        { ...baseCard, id: "future-kind", kind: "summary" },
      ],
    };
    const decoded = decodeCardsExit({ _tag: "Success", value: wire });
    expect(Exit.isSuccess(decoded)).toBe(true);
    if (Exit.isSuccess(decoded)) {
      expect(decoded.value.cards?.map((card) => [card.id, card.kind])).toEqual([
        ["known", "reply"],
        ["future-kind", "reply"],
      ]);
      expect(encodeCardsExit(decoded)).toEqual({
        _tag: "Success",
        value: {
          version: 5,
          cards: [
            { ...baseCard, id: "known", kind: "reply" },
            { ...baseCard, id: "future-kind", kind: "reply" },
          ],
        },
      });
    }

    expect(() =>
      decodePostInput({
        kind: "summary",
        title: "Status update",
        body: "All checks passed.",
      }),
    ).toThrow();
  });

  it("isolates unreadable cards, items, enrichments, and answers without failing the list", () => {
    const wire = {
      version: 9,
      cards: [
        {
          ...baseCard,
          id: "partial",
          kind: "decision",
          selectionMode: "single",
          items: [
            { id: "opt-1", label: "Ship", kind: "option" },
            { id: "future-item", label: "New item", kind: "checklist" },
          ],
          enrichments: [
            {
              id: "enr-1",
              action: "explain",
              format: "markdown",
              content: "Details",
              createdAt: 1,
            },
            {
              id: "future-enr",
              action: "forecast",
              format: "markdown",
              content: "Future",
              createdAt: 2,
            },
          ],
          answer: { action: "future-action" },
        },
        {
          ...baseCard,
          id: "unreadable-status",
          status: "archived",
        },
      ],
    };

    const decoded = decodeCardsExit({ _tag: "Success", value: wire });
    expect(Exit.isSuccess(decoded)).toBe(true);
    if (Exit.isSuccess(decoded)) {
      expect(decoded.value.cards).toHaveLength(1);
      const [card] = decoded.value.cards!;
      expect(card?.id).toBe("partial");
      expect(card?.items.map((item) => item.id)).toEqual(["opt-1"]);
      expect(card?.enrichments.map((enrichment) => enrichment.id)).toEqual(["enr-1"]);
      expect(card?.answer).toBeNull();
    }

    expect(() => decodeCardRecord({ ...baseCard, kind: "" })).toThrow();
  });

  it("isolates unreadable entries in bot and thread lists", () => {
    const bots = decodeListResult({
      version: 3,
      bots: [
        {
          id: "bot-1",
          slug: "ycd-bot",
          name: "YCD Bot",
          projectRepo: null,
          defaultEnvironmentId: null,
          memoryPath: null,
          brief: "",
          models: { worker: { invalid: 123 } },
          archived: false,
          createdAt: 1,
          updatedAt: 2,
        },
        { id: "" },
      ],
    });
    expect(bots.bots).toHaveLength(1);
    expect(bots.bots[0]?.models).toBeNull();

    const threads = decodeThreadsResult({
      version: 4,
      threads: [
        {
          id: "t-1",
          botId: "bot-1",
          environmentId: "env-1",
          threadId: "thread-1",
          title: "Topic",
          summary: "",
          status: "active",
          createdAt: 1,
          updatedAt: 2,
          runReports: [
            { runId: null, version: 4 },
            { runId: 123, version: "bad" },
          ],
        },
        {
          id: "t-2",
          botId: "bot-1",
          environmentId: "env-1",
          threadId: "thread-2",
          title: "Future status",
          summary: "",
          status: "paused",
          createdAt: 1,
          updatedAt: 2,
        },
      ],
    });
    expect(threads.threads).toHaveLength(1);
    expect(threads.threads[0]?.runReports).toEqual([{ runId: null, version: 4 }]);
  });
});
