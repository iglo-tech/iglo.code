import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { bot, layer, post, target } from "../../testkit/Bots.ts";
import * as ServerConfig from "../config.ts";
import * as Workerd from "./WorkerdBotsClient.ts";

it.effect("rejects work references in visible card text before writing to Fleet", () =>
  Effect.gen(function* () {
    const client = yield* Workerd.WorkerdBotsClient;
    const { version } = yield* client.cards({});
    for (const reference of [
      "#123 + #234 + #345",
      "Merge PR #417?",
      "PR #417",
      "PR: #417",
      "Issue #1",
      "Issue: #1",
      "Issue #298",
      "Fix #4",
      "Background: Fix #123",
      "PR 123",
      "PR 417",
      "PR 417 merged",
      "PR-417",
      "pr-417",
      "PR: 417",
      "PR nr 417",
      "PR-y 417 i 418",
      "PR-a 417",
      "PRs #12, #13",
      "PRs 123 and 456",
      "pull request 123",
      "Pull request #123",
      "pull-request-417",
      "MR 417",
      "MR-417",
      "MR#417",
      "merge request 417",
      "issues 10 and 11",
      "issues 417 and 418",
      "Issues: 417 and 418",
      "Issues: 417, 418",
      "Open issues: 417, 418",
      "Open issues: 417 and 418",
      "Open issues: #3",
      "issues #123",
      "Issues: #123",
      "issue 123",
      "issue 417",
      "Issue 417 fixed",
      "Fixed issue 417. Next step...",
      "Fixed issue 1. Next step...",
      "issue-417",
      "Issue: 417",
      "zgłoszenie 417",
      "zgłoszenia 417",
      "zgłoszeniu 417",
      "zgłoszenie nr 417",
      "GH-42",
      "gh-123",
      "GH#417",
      "gh 417",
      "iglo-tech/iglo.code#222",
      "https://github.com/acme/app/pull/42",
      "[details](https://github.com/acme/app/issues/42)",
      "https://gitlab.com/acme/app/-/merge_requests/417",
      "https://gitlab.com/acme/app/-/issues/417",
      "https://codeberg.org/acme/app/pulls/417",
      "https://github.acme.internal/acme/app/pull/417",
      "See /pull/417 for details",
      "See /issues/417 for details",
      "See `#123456`",
      "```css\nbody { color: #333 } /* Fix #123 */\n```",
    ]) {
      const error = yield* Effect.flip(client.post({ ...post, title: reference }));
      assert.equal(error._tag, "BotsError");
      assert.match(error.message, /rewrite title.*PR or issue numbers.*plain language/i);
    }
    for (const [field, fields] of [
      ["body", { kind: "reply", body: "Fixed in #123", items: [] }],
      ["items[1].label", { items: [post.items[0], { ...post.items[1], label: "Ship PR 123" }] }],
      [
        "items[0].description",
        { items: [{ ...post.items[0], kind: "point", description: "See GH-42" }] },
      ],
    ] as const) {
      const error = yield* Effect.flip(client.post({ ...post, ...fields }));
      assert.include(error.message, field);
    }
    assert.isTrue((yield* client.cards({ sinceVersion: version })).unchanged);
  }).pipe(Effect.provide(layer)),
);

it.effect("accepts technical details, Markdown and CSS colors without scanning internal ids", () =>
  Effect.gen(function* () {
    const client = yield* Workerd.WorkerdBotsClient;
    const input = {
      ...post,
      dedupeKey: "GH-42",
      title: "Choose a theme for the upload screen",
      body: [
        "# Summary\n## 1. Title\n### Known issues\n\n1. Checkout retries double-charge",
        "Remaining issues\n1. Tax rounding",
        "Known issues:\n1. Duplicate webhooks",
        "Known issues: 1. Checkout retries double-charge",
        "Remaining issues: 1. Tax rounding, 2. Duplicate webhooks",
        "Remaining issues 1. Tax rounding",
        "Known issues: 1) Checkout retries",
        "Brak zgłoszeń: 1. Logowanie",
        "Known issues: 100% resolved",
        "Issues: 24 hours without errors",
        "Issues: 3 times today",
        "No issues: 5 minutes after deploy",
        "Issues: 1.5x faster",
        "Issues: 2 open, 1 resolved",
        "Open issues: 3",
        "Zgłoszenia: 3 otwarte",
        "No issues 24 hours after rollout. We saw connection issues 3 times today.",
        "Fixes sync issues 100% of the time. There were issues 5 minutes after deploy.",
        "Brak zgłoszeń 3 dni po wdrożeniu; wykryto issues 2 razy.",
        "Step 1 has 3 options. Node 26, 256 MB, port 8787, HTTP 404, v1.8.0, 2026-12-28 at 12:30.",
        "See foo.ts#L42, #step-2, #000, #000000, https://example.com/posts/123, https://example.com/docs#section-1 and https://example.com/#123.",
        "`color: #333`, `background-color: #123456`, `border-top: 4px solid #478`, `box-shadow: 0 1px 2px #000`, `box-shadow: 0 1px 2px #478`",
        "```css\n.card { color: #000; background: #112233; border: 1px solid #444; border-top: 4px solid #478; box-shadow: 0 1px 2px #000 }\n```",
      ].join("\n"),
      items: [
        { ...post.items[0], id: "#4", label: "Light (#fff)" },
        { ...post.items[1], label: "Dark (#0a0b0c)", description: "Pink accents (#ff00aa)" },
      ],
    };
    const { card } = yield* client.post(input);
    assert.equal(card.body, input.body);
    assert.deepEqual(card.items, input.items);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "bypasses reference validation for automaticResult cards while keeping interactive posts rejected",
  () =>
    Effect.gen(function* () {
      const client = yield* Workerd.WorkerdBotsClient;
      const interactive = {
        ...post,
        kind: "reply" as const,
        title: "Investigate PR #417",
        body: "Checkout retries double-charge.",
        items: [],
      };
      const error = yield* Effect.flip(client.post(interactive));
      assert.equal(error._tag, "BotsError");
      assert.match(error.message, /rewrite title.*PR or issue numbers/i);

      const { card } = yield* client.post({ ...interactive, automaticResult: true });
      assert.equal(card.title, "Investigate PR #417");
      assert.equal(card.body, interactive.body);
    }).pipe(Effect.provide(layer)),
);

it.effect("uses the worker's routes, revisions, filters and conflict status", () =>
  Effect.gen(function* () {
    const client = yield* Workerd.WorkerdBotsClient;
    yield* client.archive({ id: bot.id, archived: true });
    assert.lengthOf((yield* client.list({})).bots, 0);
    assert.isTrue((yield* client.getBot(bot.id)).archived);
    yield* client.register(bot.id, { ...target, title: "Worker" });
    assert.equal((yield* client.threads(bot.id)).threads[0]?.threadId, target.threadId);
    const { card, version } = yield* client.post(post);
    assert.isTrue((yield* client.cards({ sinceVersion: version })).unchanged);
    const snoozedUntil = Date.parse("2099-01-01T10:00:00Z");
    yield* client.setStatus({ cardId: card.id, status: "later", snoozedUntil });
    const snoozed = (yield* client.cards({ botId: bot.id, status: "later" })).cards?.[0];
    assert.equal(snoozed?.id, card.id);
    assert.equal(snoozed?.snoozedUntil, snoozedUntil);
    assert.isNumber(snoozed?.snoozedAt);
    const result = yield* client.enrich({
      cardId: card.id,
      action: "explain",
      format: "markdown",
      content: "Details",
    });
    assert.equal(result.card.enrichments[0]?.id, result.enrichment.id);
    const entry = { cardId: card.id, answer: { freeText: "OK" } };
    yield* client.answer(entry);
    const error = yield* Effect.flip(client.answer(entry));
    assert.equal(error._tag, "BotsError");
    if (error._tag === "BotsError") assert.equal(error.status, 409);
  }).pipe(Effect.provide(layer)),
);

it.effect("reports unavailable when fleet.json is absent", () =>
  Effect.gen(function* () {
    const client = yield* Workerd.WorkerdBotsClient;
    const error = yield* Effect.flip(client.list({}));
    assert.equal(error._tag, "BotsUnavailableError");
    assert.include(error.message, "fleet.json");
  }).pipe(
    Effect.provide(
      Workerd.layer.pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "bots-" })),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);
