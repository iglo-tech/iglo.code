import { historicalMessage } from "@t3tools/provider-core/server/handoffBudget";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { ThreadCheckpoints } from "./ThreadCheckpointService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import {
  limitRecoveryCommand,
  continuationSource,
  quotaRetryTime,
  workflowMessage,
} from "./usageLimitRecovery.ts";

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const checkpoints = yield* ThreadCheckpoints;
  // Only the open step wait can deliver these, including arms left by older servers.
  const workflowOwns = Effect.fn("UsageLimitRecoveryWorker.workflowOwns")(function* (
    candidate: ProjectionStore.ProjectionLimitRecoveryCandidate,
  ) {
    if (candidate.limitRecovery?.manual && candidate.limitRecovery.runId === candidate.latestRunId)
      return false;
    let id = candidate.latestRunId;
    const seen = new Set<typeof id>();
    while (id && !seen.has(id)) {
      seen.add(id);
      const run = yield* projections.getRun(candidate.id, id);
      if (!run) return true;
      if (workflowMessage(run, candidate.workflowRun !== undefined)) return true;
      // A person continuing a turn owns the new work, even on a former workflow thread.
      if (run.manualLimitResume || run.manualContinuationOfRunId !== undefined) return false;
      id = continuationSource(run) ?? null;
    }
    return false;
  });
  const due = DueHint.make();
  let checkpointRevisions = new Map<string, number>();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) => {
      const revision = checkpointRevisions.get(event.threadId);
      const checkpointChanged =
        revision !== undefined &&
        ((event.type === "turn-item.updated" &&
          event.payload.completedAt !== null &&
          (event.payload.type === "approval_request" ||
            historicalMessage(event.payload) !== null)) ||
          (event.type === "run.updated" && event.payload.status === "rolled_back"));
      if (checkpointChanged) checkpointRevisions.set(event.threadId, revision + 1);
      const cacheChanged =
        revision !== undefined &&
        (event.type === "provider-thread.updated" ||
          (event.type === "provider-turn.updated" && event.payload.tokenUsage !== undefined));
      return checkpointChanged || cacheChanged || affectsLimitRecovery(event)
        ? due.invalidate
        : Effect.void;
    }),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
    });
    let acted = false;
    for (const thread of candidates) {
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null || (yield* workflowOwns(thread))) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    const compactConfigured =
      preferences.threadCompactionModelSelection !== null ||
      Object.values(preferences.projectSettingsOverrides).some(
        (project) => project.threadCompactionModelSelection != null,
      );
    const paused = compactConfigured
      ? yield* projections.getLimitRecoveryCandidates({
          now,
          autoResume: preferences.autoResumeLimitedThreads,
          snooze: false,
          includePendingResumes: true,
        })
      : [];
    const preparing = paused.flatMap((candidate) => {
      const resumeAtMs = quotaRetryTime(candidate);
      if (
        candidate.latestRunId === null ||
        !(candidate.limitRecovery?.autoResume || candidate.workflowRun !== undefined) ||
        !(resumeAtMs > nowMs)
      )
        return [];
      return [
        {
          id: candidate.id,
          latestRunId: candidate.latestRunId,
          revision: checkpointRevisions.get(candidate.id) ?? 0,
          resumeAtMs,
        },
      ];
    });
    checkpointRevisions = new Map(preparing.map(({ id, revision }) => [id, revision]));
    yield* checkpoints.preparePaused(preparing);
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
