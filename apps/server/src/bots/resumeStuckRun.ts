import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotRunResume } from "@t3tools/contracts/bots";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { isSetupFailure } from "../orchestration-v2/stuckWork.ts";
import type { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";

/** Continues the failed run a card names. Work that moved on since is left alone. */
export const resumeStuckRun = Effect.fn("resumeStuckRun")(function* (
  threadId: ThreadId,
  { runId, modelSelection }: BotRunResume,
  retrySetup: ThreadLaunchService["Service"]["retryPreparation"],
) {
  const threads = yield* ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const latest = threads
    .getThreadRecords(threadId, ["runs"])
    .pipe(Effect.map(({ runs }) => latestExecutedRun(runs)));
  const movedOn = (run: Effect.Success<typeof latest>) =>
    run !== null && (run.id !== runId || run.status !== "failed");
  const before = yield* latest;
  if (before === null || movedOn(before)) return before;
  const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
    turnItemTypes: ["error"],
    turnItemRunIds: [runId],
  });
  const commandId = CommandId.make(yield* random.uuidV4());
  const resumed = isSetupFailure(latestRootProviderFailure(before, turnItems))
    ? retrySetup({ commandId, threadId, runId })
    : threads.dispatch({
        type: "message.dispatch",
        commandId,
        messageId: MessageId.make(yield* random.uuidV4()),
        threadId,
        text: "",
        attachments: [],
        manualContinuationOfRunId: runId,
        ...(modelSelection === undefined ? {} : { modelSelection }),
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "server",
      });
  yield* resumed.pipe(
    // Two devices can answer one card; the second finds the work already going.
    Effect.catch((error) =>
      latest.pipe(Effect.flatMap((run) => (movedOn(run) ? Effect.void : Effect.fail(error)))),
    ),
  );
  return yield* latest;
});
