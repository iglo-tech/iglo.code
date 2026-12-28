import * as B from "@t3tools/contracts/bots";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as BotCompletionGuard from "../../../bots/BotCompletionGuard.ts";
import { WorkerdBotsClient, failure } from "../../../bots/WorkerdBotsClient.ts";
import { threadCallerRequired } from "../../McpInvocationContext.ts";
import * as Access from "../../McpToolAccess.ts";
import type { Caller } from "../../threadAccess.ts";
import { BotsToolkit, type ResolveInput, type UpdateInput } from "./tools.ts";

export function operations(
  client: WorkerdBotsClient["Service"],
  guard: BotCompletionGuard.BotCompletionGuard["Service"],
  target: B.BotTarget,
  title: string,
  botId?: string,
  reportRunId?: RunId,
) {
  const owns = (row: B.BotTarget) =>
    row.environmentId === target.environmentId && row.threadId === target.threadId;
  return {
    post: Effect.fn("Bots.post")(function* (input: typeof B.PostInput.Type) {
      const id = botId ?? input.botId;
      if (!id || (input.botId && input.botId !== id))
        return yield* failure("Use the worker's bot or specify botId outside a bot thread.");
      return yield* client.post({ ...input, ...target, botId: id, reportRunId });
    }),
    resolve: Effect.fn("Bots.resolve")(function* (input: typeof ResolveInput.Type) {
      if (!owns(yield* client.getCard(input.cardId)))
        return yield* failure("Only the posting thread can resolve this card.");
      return yield* input.status === "answered"
        ? client.answer({ cardId: input.cardId, answer: { action: "ack" } })
        : client.setStatus({ cardId: input.cardId, status: "dismissed" });
    }),
    update: Effect.fn("Bots.update")(function* (input: typeof UpdateInput.Type) {
      if (!botId) return yield* failure("This thread has no bot.");
      const current = (yield* client.threads(botId, "all")).threads.find(owns);
      const status = input.status ?? current?.status ?? "active";
      const check = status === "closed" ? yield* guard.close({ ...target, botId }) : {};
      return yield* client.register(botId, {
        ...check,
        ...target,
        title,
        summary: input.summary ?? current?.summary ?? "",
        status: input.status ?? current?.status ?? "active",
        preserveStatus: input.status === undefined,
        reportRunId,
      });
    }),
  };
}
const run = Effect.fn("Bots.run")(function* <A>(
  { scope, caller }: Caller,
  op: (
    ops: ReturnType<typeof operations>,
  ) => Effect.Effect<A, B.BotsError | B.BotsUnavailableError>,
) {
  if (!caller) return yield* threadCallerRequired("manage bot cards");
  const worker = operations(
    yield* WorkerdBotsClient,
    { environmentId: scope.environmentId, threadId: caller.id },
    caller.title,
    caller.botId,
    caller.activeRunId ?? undefined,
  );
  return yield* op(worker).pipe(
    Effect.mapError(
      (error) => new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
    ),
  );
});
const linked = { linkedCallers: "allowed" } as const;
export const layer = Access.toLayer(BotsToolkit, {
  bot_card_post: Access.writes((input, caller) => run(caller, (ops) => ops.post(input)), linked),
  bot_card_resolve: Access.writes(
    (input, caller) => run(caller, (ops) => ops.resolve(input)),
    linked,
  ),
  bot_thread_update: Access.writes(
    (input, caller) => run(caller, (ops) => ops.update(input)),
    linked,
  ),
});
