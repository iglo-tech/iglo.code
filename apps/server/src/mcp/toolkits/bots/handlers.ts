import * as B from "@t3tools/contracts/bots";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as BotCompletionGuard from "../../../bots/BotCompletionGuard.ts";
import { WorkerdBotsClient, failure } from "../../../bots/WorkerdBotsClient.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { McpInvocationContext, requireThreadScope } from "../../McpInvocationContext.ts";
import * as Access from "../../McpToolAccess.ts";
import { BotsToolkit, type ResolveInput, type UpdateInput } from "./tools.ts";

export function operations(
  client: WorkerdBotsClient["Service"],
  guard: BotCompletionGuard.BotCompletionGuard["Service"],
  target: B.BotTarget,
  title: string,
  botId?: string,
) {
  const owns = (row: B.BotTarget) =>
    row.environmentId === target.environmentId && row.threadId === target.threadId;
  return {
    post: Effect.fn("Bots.post")(function* (input: typeof B.PostInput.Type) {
      const id = botId ?? input.botId;
      if (!id || (input.botId && input.botId !== id))
        return yield* failure("Use the worker's bot or specify botId outside a bot thread.");
      return yield* guard.post({ ...input, ...target, botId: id });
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
      });
    }),
  };
}
const caller = Effect.gen(function* () {
  const scope = yield* requireThreadScope(yield* McpInvocationContext, "manage bot cards");
  const threadId = scope.thread.threadId;
  const { thread } = yield* (yield* ThreadManagementService).getThreadRecords(threadId, []);
  return operations(
    yield* WorkerdBotsClient,
    yield* BotCompletionGuard.BotCompletionGuard,
    { environmentId: scope.environmentId, threadId },
    thread.title,
    thread.bot?.botId,
  );
});
const run = <A>(
  op: (
    ops: ReturnType<typeof operations>,
  ) => Effect.Effect<A, B.BotsError | B.BotsUnavailableError>,
) =>
  caller.pipe(
    Effect.flatMap(op),
    Effect.mapError(
      (error) => new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
    ),
  );
const linked = { linkedCallers: "allowed" } as const;
export const layer = Access.toLayer(BotsToolkit, {
  bot_card_post: Access.writes((input) => run((ops) => ops.post(input)), linked),
  bot_card_resolve: Access.writes((input) => run((ops) => ops.resolve(input)), linked),
  bot_thread_update: Access.writes((input) => run((ops) => ops.update(input)), linked),
});
