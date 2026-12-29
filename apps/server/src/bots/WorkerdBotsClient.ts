import * as B from "@t3tools/contracts/bots";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as Request from "effect/http/HttpClientRequest";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { loadFleetConnection } from "../FleetSettings.ts";
import { botCardGuidance, botWritingGuidance } from "./BotCardGuidance.ts";
import { botCardReferenceField } from "./BotCardValidation.ts";

export { BotsUnavailableError } from "@t3tools/contracts/bots";

export const failure = (message: string) => new B.BotsError({ message });
const unavailable = () =>
  new B.BotsUnavailableError({
    message: "Enroll this server in Fleet (workerd) with fleet.json to use bots.",
  });
const segment = (id: string) => encodeURIComponent(id);
const query = (input: Record<string, string | number | undefined>) => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(input))
    if (value !== undefined) params.set(key, String(value));
  return params.size ? "?" + params.toString() : "";
};

export function invalidChoices({ kind, items, selectionMode }: typeof B.PostInput.Type) {
  if (
    (kind === "reply" || kind === "done") &&
    ((selectionMode ?? "none") !== "none" || items?.some((item) => item.kind === "option"))
  )
    return failure(
      'Use kind "decision" or "question" for choices. Reply and done require selectionMode "none" and no options.',
    );
  return undefined;
}

export const makeClient = (
  client: HttpClient.HttpClient,
  connection: { url: string; token: string } | undefined,
) => {
  const request = Effect.fn("WorkerdBotsClient.request")(
    function* <S extends Schema.Decoder<unknown>>(
      path: string,
      schema: S,
      body?: object,
    ): Effect.fn.Return<S["Type"], B.BotsUnavailableError | B.BotsError> {
      if (!connection) return yield* unavailable();
      const url = connection.url + "/v1/" + path;
      const req =
        body === undefined
          ? Request.get(url)
          : Request.post(url).pipe(Request.bodyJsonUnsafe(body));
      const response = yield* client.execute(req.pipe(Request.bearerToken(connection.token))).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.mapError(() => failure("Cannot reach Fleet.")),
      );
      if (response.status !== 200) {
        const detail = yield* response.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ error: Schema.String }))),
          Effect.map((x) => x.error),
          Effect.orElseSucceed(() => "Fleet request failed."),
        );
        return yield* new B.BotsError({ message: detail, status: response.status });
      }
      return yield* response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(schema)),
        Effect.mapError(() => failure("Invalid Fleet response.")),
      );
    },
    Effect.timeoutOrElse({
      duration: "4 seconds",
      orElse: () => Effect.fail(failure("Fleet request timed out.")),
    }),
  );
  const list = (input: typeof B.ListInput.Type) =>
    request("bots?includeArchived=" + (input.includeArchived ? "1" : "0"), B.ListResult);
  const cards = (input: typeof B.CardsInput.Type & Partial<B.BotTarget>) =>
    request("cards" + query(input), B.CardsResult);
  return {
    configured: connection !== undefined,
    list,
    cards,
    upsert: (input: typeof B.UpsertInput.Type) => request("bots", B.BotResult, input),
    archive: ({ id, archived }: typeof B.ArchiveInput.Type) =>
      request("bots/" + segment(id) + "/archive", B.BotResult, { archived }),
    threads: (
      id: string,
      status: B.BotThreadStatus | "all" = "active",
      reportRunIds?: readonly RunId[],
    ) => {
      const params = new URLSearchParams({ status });
      for (const runId of reportRunIds ?? []) params.append("reportRunId", runId);
      return request("bots/" + segment(id) + "/threads?" + params.toString(), B.ThreadsResult);
    },
    register: (
      id: string,
      input: B.BotThreadInput & {
        readonly expectedVersion?: number;
        readonly ensureOnly?: boolean;
        readonly preserveStatus?: boolean;
        readonly reportRunId?: RunId | undefined;
      },
    ) => request("bots/" + segment(id) + "/threads", B.ThreadResult, input),
    post: Effect.fn("WorkerdBotsClient.post")(function* (
      input: typeof B.PostInput.Type &
        B.BotTarget & {
          botId: string;
          readonly verifiedFor?: number;
          readonly expectedVersion?: number;
          readonly automaticResult?: boolean;
          readonly reportRunId?: RunId | undefined;
        },
    ) {
      const invalid = invalidChoices(input);
      if (invalid) return yield* invalid;
      const field = input.automaticResult ? undefined : botCardReferenceField(input);
      if (field) return yield* failure(`Card not posted. Rewrite ${field}. ${botWritingGuidance}`);
      const { items } = input;
      if (items?.some((item) => item.kind !== items[0]?.kind))
        return yield* failure(`Card not posted. ${botCardGuidance}`);
      return yield* request(
        "cards",
        B.PostResult,
        input.kind === "done" || input.kind === "reply"
          ? { ...input, selectionMode: "none" }
          : input,
      );
    }),
    answer: ({ cardId, answer }: Pick<typeof B.AnswerInput.Type, "cardId" | "answer">) =>
      request("cards/" + segment(cardId) + "/answer", B.CardResult, { answer }),
    setStatus: ({ cardId, status }: typeof B.StatusInput.Type) =>
      request("cards/" + segment(cardId) + "/status", B.CardResult, { status }),
    enrich: ({ cardId, ...body }: typeof B.EnrichInput.Type) =>
      request("cards/" + segment(cardId) + "/enrich", B.ActionResult, body),
    getBot: Effect.fn("WorkerdBotsClient.getBot")(function* (id: string) {
      const bot = (yield* list({ includeArchived: true })).bots.find((b) => b.id === id);
      return bot ?? (yield* failure("Unknown bot."));
    }),
    getCard: Effect.fn("WorkerdBotsClient.getCard")(function* (id: string) {
      const card = (yield* cards({ status: "all" })).cards?.find((c) => c.id === id);
      return card ?? (yield* failure("Unknown card."));
    }),
  };
};
export class WorkerdBotsClient extends Context.Service<
  WorkerdBotsClient,
  ReturnType<typeof makeClient>
>()("t3/bots/WorkerdBotsClient") {}
export const layer = Layer.effect(
  WorkerdBotsClient,
  Effect.gen(function* () {
    const connection = yield* loadFleetConnection.pipe(Effect.orElseSucceed(() => undefined));
    return makeClient(yield* HttpClient.HttpClient, connection?.config);
  }),
);
