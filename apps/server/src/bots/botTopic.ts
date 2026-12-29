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
