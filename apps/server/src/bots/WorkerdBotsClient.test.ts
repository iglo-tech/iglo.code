import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { bot, layer, post, target } from "../../testkit/Bots.ts";
import * as ServerConfig from "../config.ts";
import * as Workerd from "./WorkerdBotsClient.ts";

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
