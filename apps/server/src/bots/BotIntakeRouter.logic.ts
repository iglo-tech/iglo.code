import type * as B from "@t3tools/contracts/bots";
import * as Schema from "effect/Schema";
export const Decision = Schema.Union([
  Schema.Struct({
    decision: Schema.Literal("existing"),
    threadId: Schema.optional(Schema.NullOr(Schema.String)),
    confidence: Schema.Literals(["high", "low"]),
  }),
  Schema.Struct({
    decision: Schema.Literal("new"),
    title: Schema.optional(Schema.NullOr(Schema.String)),
  }),
]);
export function route(
  input: typeof B.IntakeInput.Type,
  active: readonly B.BotThreadRecord[],
  decision?: typeof Decision.Type,
) {
  if (input.targetThread)
    return {
      target: input.targetThread,
      title:
        active.find(
          (t) =>
            t.threadId === input.targetThread?.threadId &&
            t.environmentId === input.targetThread.environmentId,
        )?.title ?? input.targetThread.threadId,
    };
  if (!input.forceNewThread && active.length) {
    if (decision === undefined) return null;
    if (decision.decision === "existing" && decision.confidence === "high") {
      const matches = active.filter((t) => t.threadId === decision.threadId);
      if (matches.length === 1) return { target: matches[0], title: matches[0]!.title };
    }
  }
  return {
    target: undefined,
    title:
      (decision?.decision === "new" ? decision.title?.trim() : "") ||
      input.text.trim().split("\n")[0]?.slice(0, 100) ||
      "New task",
  };
}
