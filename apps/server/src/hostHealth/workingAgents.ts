import type { HostHealthSnapshot } from "@t3tools/contracts/hostHealth";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

function isAgentWorking(thread: OrchestrationV2ThreadShell): boolean {
  switch (thread.activityRunStatus) {
    case "preparing":
    case "starting":
    case "running": {
      const request = thread.pendingRuntimeRequest;
      const waitsOnUser =
        request !== null && request.blocking !== false && request.kind !== "auth_refresh";
      return !waitsOnUser && !thread.blockedOnThreadWait && !thread.delegateQuotaPaused;
    }
    default:
      return false;
  }
}

/** Adds how many agent threads work on this machine now, or nothing when that cannot be read. */
export const withWorkingAgents = Effect.fn("hostHealth.withWorkingAgents")(function* (
  threads: Pick<ThreadManagementService.ThreadManagementService["Service"], "getShellSnapshot">,
  snapshot: HostHealthSnapshot,
) {
  return yield* threads.getShellSnapshot({ activityCandidatesOnly: true }).pipe(
    Effect.map((shells): HostHealthSnapshot => ({
      ...snapshot,
      // Archiving does not stop a run.
      workingAgents: [...shells.threads, ...shells.archivedThreads].filter(isAgentWorking).length,
    })),
    Effect.catch((cause) =>
      Effect.logWarning("Could not count the working agents.", { cause }).pipe(Effect.as(snapshot)),
    ),
  );
});
