import type { BotCardRecord } from "@t3tools/contracts/bots";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";

export function isIndependentTopic(thread: OrchestrationV2AppThread) {
  return (
    thread.lineage.parentThreadId === null &&
    !thread.delegatedFrom &&
    !thread.workflowRun &&
    !thread.forkedFrom &&
    !thread.pullRequests?.some((link) => link.reviewTarget)
  );
}

export function isAutomaticReplyCard(card: Pick<BotCardRecord, "kind" | "dedupeKey">) {
  return card.kind === "reply" && Boolean(card.dedupeKey?.startsWith("result:"));
}
