import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { latestStartedRun } from "./ForkContextRotation.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

// Claude's longest prompt cache lasts an hour, so an older idle thread has nothing left to
// compact before expiry, and its context check already ran when its run settled.
const REARM_WINDOW_MS = 2 * 60 * 60_000;
const REARM_MAX_THREADS = 100;

type SettledRun = {
  readonly id: RunId;
  readonly userMessageId: MessageId;
  readonly freshContext?: boolean | undefined;
};

/**
 * Threads whose latest run settled shortly before startup, newest first, so services that
 * act on settled runs can re-arm from persisted projections instead of in-memory timers.
 */
const recentlySettledThreadRuns = Effect.fn("ForkThreadRearm.recentlySettledThreadRuns")(function* (
  projections: Pick<ProjectionStoreV2Shape, "listActiveThreads" | "getThreadRecords">,
) {
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const threads = (yield* projections.listActiveThreads())
    .filter(
      (thread) =>
        thread.settledAt === null &&
        thread.settledOverride !== "settled" &&
        isListedThreadLineage(thread.lineage) &&
        nowMs - DateTime.toEpochMillis(thread.updatedAt) <= REARM_WINDOW_MS,
    )
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    )
    .slice(0, REARM_MAX_THREADS);
  const settled: Array<{ readonly threadId: ThreadId; readonly run: SettledRun }> = [];
  for (const thread of threads) {
    const { runs } = yield* projections
      .getThreadRecords(thread.id, ["runs"], { latestRunLimit: 3 })
      .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
    const latest = latestStartedRun(runs);
    if (latest?.status === "completed" || latest?.status === "failed") {
      settled.push({
        threadId: thread.id,
        run: {
          id: latest.id,
          userMessageId: latest.userMessageId,
          freshContext: latest.freshContext,
        },
      });
    }
  }
  return settled;
});

/**
 * Runs `arm` for each recently settled thread, a few at a time so an upgrade restart does not
 * start every thread's compaction at once. A failed scan only logs.
 */
export const rearmSettledThreads = <R>(
  projections: Pick<ProjectionStoreV2Shape, "listActiveThreads" | "getThreadRecords">,
  arm: (threadId: ThreadId, run: SettledRun) => Effect.Effect<unknown, never, R>,
) =>
  recentlySettledThreadRuns(projections).pipe(
    Effect.flatMap((settled) =>
      Effect.forEach(settled, ({ threadId, run }) => arm(threadId, run), {
        concurrency: 4,
        discard: true,
      }),
    ),
    Effect.catch((cause) => Effect.logWarning("re-arm after startup skipped", { cause })),
  );
