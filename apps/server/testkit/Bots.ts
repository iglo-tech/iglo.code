import * as NodeModule from "node:module";
import * as NodeSqlite from "node:sqlite";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as Request from "effect/http/HttpClientRequest";
import * as Response from "effect/http/HttpClientResponse";
import { makeClient, WorkerdBotsClient } from "../src/bots/WorkerdBotsClient.ts";

const hooks = NodeModule.registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== "cloudflare:workers") return next(specifier, context);
    return {
      shortCircuit: true,
      url: "data:text/javascript,export function DurableObject(ctx){this.ctx=ctx}",
    };
  },
});
const {
  Bots,
  default: worker,
}: {
  Bots: new (ctx: object, env: object) => object;
  default: { fetch: (request: Request, env: object) => Promise<Response> };
} = NodeModule.createRequire(import.meta.url)("../../../infra/fleet-settings/worker.js");
hooks.deregister();

export const target = {
  environmentId: EnvironmentId.make("host"),
  threadId: ThreadId.make("worker"),
};
export const bot = { id: "test", slug: "test", name: "Test" };
export const post = {
  ...target,
  botId: bot.id,
  kind: "question",
  title: "Choose",
  body: "Details",
  items: [
    { kind: "option", id: "a", label: "One" },
    { kind: "option", id: "b", label: "Two" },
  ],
} as const;

export const layer = Layer.effect(
  WorkerdBotsClient,
  Effect.gen(function* () {
    const db = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(":memory:")),
      (db) => Effect.sync(() => db.close()),
    );
    const storage = {
      sql: {
        exec(query: string, ...args: NodeSqlite.SQLInputValue[]) {
          if (query.trimStart().startsWith("CREATE")) return db.exec(query);
          const rows = db.prepare(query).all(...args);
          return { toArray: () => rows };
        },
      },
      transactionSync: <T>(fn: () => T) => fn(),
    };
    const instance = new Bots({ storage }, {});
    const token = "a".repeat(32);
    const env = {
      HOST_TOKENS: `{"host":"${token}"}`,
      BOTS: { getByName: () => instance },
    };
    const transport = HttpClient.make((request) =>
      Effect.gen(function* () {
        const web = yield* Request.toWeb(request).pipe(Effect.orDie);
        return Response.fromWeb(request, yield* Effect.promise(() => worker.fetch(web, env)));
      }),
    );
    const client = makeClient(transport, { url: "http://localhost", token });
    yield* client.upsert(bot);
    return client;
  }),
);
