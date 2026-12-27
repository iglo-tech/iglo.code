import * as B from "@t3tools/contracts/bots";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import { WorkerdBotsClient } from "../../../bots/WorkerdBotsClient.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { McpInvocationContext, hiddenFromOutsideClients } from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [McpInvocationContext, ThreadManagementService, WorkerdBotsClient],
};
export const ResolveInput = Schema.Struct({
  cardId: B.BotCardId,
  status: Schema.Literals(["dismissed", "answered"]),
});
export const UpdateInput = Schema.Struct({
  summary: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(B.BotThreadStatus),
});
export const BotsToolkit = Toolkit.make(
  Tool.make("bot_card_post", {
    ...shared,
    description:
      "Ask for a decision, question or blocker, or report a finished task. No progress cards. Use option items for selectable choices. A point is a non-selectable assumption or note shown above options. Post independent decisions or questions as separate cards, never as points. Reuse dedupeKey to update a pending card. Outside a bot thread pass botId to escalate.",
    parameters: B.PostInput,
    success: B.PostResult,
  }).annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
  Tool.make("bot_card_resolve", {
    ...shared,
    description: "Withdraw or mark answered a card this thread posted when the issue clears.",
    parameters: ResolveInput,
    success: B.CardResult,
  }).annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
  Tool.make("bot_thread_update", {
    ...shared,
    description: "Update this bot thread’s one-sentence routing summary. Close when finished.",
    parameters: UpdateInput,
    success: B.ThreadResult,
  }).annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
);
