import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { layer, post } from "../../testkit/Bots.ts";
import { make } from "./BotCardActions.ts";
import { WorkerdBotsClient } from "./WorkerdBotsClient.ts";

it.effect("reads context without appending and stores escaped themed visualizations", () =>
  Effect.gen(function* () {
    const client = yield* WorkerdBotsClient;
    const { card } = yield* client.post(post);
    const messages = [{ role: "user", text: "Prior turn" }];
    const run = yield* make(
      () => Effect.succeed(messages),
      (_bot, prompt) => {
        assert.include(prompt, "Prior turn");
        assert.include(prompt, "Never use PR or issue numbers");
        return Effect.succeed(
          prompt.includes("visualize")
            ? "```json\n" +
                JSON.stringify({
                  title: "<script>alert(1)</script>",
                  rows: [{ label: "A", detail: '<img src="https://example.com">' }],
                }) +
                "\n```"
            : "Details",
        );
      },
    );
    for (const action of ["explain", "describe", "recommend"] as const)
      assert.equal((yield* run({ cardId: card.id, action })).enrichment.format, "markdown");
    const { enrichment } = yield* run({ cardId: card.id, action: "visualize", itemId: "a" });
    assert.equal(enrichment.format, "html");
    assert.include(enrichment.content, "--chart-1");
    assert.notMatch(enrichment.content, /<script|<img/);
    assert.lengthOf((yield* client.getCard(card.id)).enrichments, 4);
    assert.deepEqual(messages, [{ role: "user", text: "Prior turn" }]);
  }).pipe(Effect.provide(layer)),
);
