import { extractJsonObject } from "@t3tools/shared/schemaJson";
import type * as B from "@t3tools/contracts/bots";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { rejectViewportHeight } from "../htmlRender/HtmlRender.ts";
import { botWritingGuidance } from "./BotCardGuidance.ts";
import type { Generate } from "./BotGeneration.ts";
import type { BotThreads } from "./BotThreads.ts";
import { WorkerdBotsClient, failure } from "./WorkerdBotsClient.ts";

const Visual = Schema.fromJsonString(
  Schema.Struct({
    title: Schema.NonEmptyString,
    rows: Schema.NonEmptyArray(
      Schema.Struct({ label: Schema.NonEmptyString, detail: Schema.String }),
    ),
  }),
);
const decodeVisual = Schema.decodeEffect(Visual);
const escapeText = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const visualize = Effect.fn("BotCardActions.visualize")(
  function* (raw: string) {
    const { title, rows } = yield* decodeVisual(extractJsonObject(raw));
    const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>
 body{background:var(--background,#fff);color:var(--foreground,#222);font:1rem/1.5 system-ui;overflow-wrap:anywhere}
 main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(15rem,100%),1fr));gap:1rem}
 article{padding:1rem;background:var(--card,#fafafa);border:1px solid var(--border,#ccc);border-top:4px solid var(--accent)}
 </style></head><body><h1>${escapeText(title)}</h1><main>${rows.map(({ label, detail }, i) => `<article style="--accent:var(--chart-${(i % 6) + 1},#478)"><strong>${escapeText(label)}</strong><p>${escapeText(detail)}</p></article>`).join("")}</main></body></html>`;
    yield* rejectViewportHeight(html);
    return html;
  },
  Effect.mapError(() => failure("Invalid bot visualization.")),
);

const encodePrompt = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
export const make = Effect.fn("BotCardActions.make")(function* (
  recent: BotThreads["recent"],
  generate: Generate,
) {
  const client = yield* WorkerdBotsClient;
  return Effect.fn("BotCardActions.runAction")(function* (input: typeof B.RunActionInput.Type) {
    const card = yield* client.getCard(input.cardId);
    if (input.itemId !== undefined && !card.items.some((item) => item.id === input.itemId))
      return yield* failure("Unknown card item.");
    const bot = yield* client.getBot(card.botId);
    const messages = yield* recent(card);
    const visual = input.action === "visualize";
    const instructions = visual
      ? 'Organize a visual comparison as JSON {"title":"...","rows":[{"label":"...","detail":"..."}]}.'
      : "Write concise Markdown for the user.";
    const result = yield* generate(
      bot,
      `${input.action} the card or specified item. ${botWritingGuidance} ${instructions}\n` +
        encodePrompt({
          title: card.title,
          body: card.body,
          items: card.items,
          itemId: input.itemId,
          messages,
        }),
    );
    return yield* client.enrich({
      ...input,
      format: visual ? "html" : "markdown",
      content: visual ? yield* visualize(result) : result,
    });
  });
});
