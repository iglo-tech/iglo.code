import { historicalMessage } from "@t3tools/provider-core/server/handoffBudget";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { CommandId, type RunId } from "@t3tools/contracts/baseSchemas";
import { resolveTextGenerationSelectionEnabled } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { instanceHubs } from "@t3tools/shared/usageLimits";
import * as Option from "effect/Option";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import {
  IDLE_COMPACTION_TEXT,
  isCompactionCommandMessage,
  isListedThreadLineage,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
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
  checkedAt,
  loginChanged,
  resolveLimit,
  failedAt,
  MAX_OVERDUE_ARM_MS,
  limitRecoveryCommand,
  limitCompactionMessageId,
  isLimitCompaction,
  continuationSource,
  quotaRetryTime,
  snapshotRefusalProbe,
  soonestApplicableWindowReset,
  workflowMessage,
  type RefusalProbeBaseline,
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
  // Each refused `/compact` is repeated once; a repeat that fails too takes the ordinary recovery.
  const repeatedCompactions = new Set<RunId>();
  const compactWithoutMainModel = Effect.fn("UsageLimitRecoveryWorker.compactWithoutMainModel")(
    function* (
      candidate: ProjectionStore.ProjectionLimitRecoveryCandidate,
      preferences: Effect.Success<typeof settings.getSettings>,
      now: DateTime.Utc,
    ) {
      const { id: threadId, latestRunId: runId } = candidate;
      if (
        runId === null ||
        repeatedCompactions.has(runId) ||
        candidate.limitRecovery?.runId === runId ||
        !isListedThreadLineage(candidate.lineage) ||
        (candidate.snoozedUntil != null && DateTime.isGreaterThan(candidate.snoozedUntil, now)) ||
        DateTime.toEpochMillis(now) - DateTime.toEpochMillis(failedAt(candidate)) >
          MAX_OVERDUE_ARM_MS
      )
        return false;
      const message = yield* projections.getRunMessage(threadId, runId);
      if (!message || !isCompactionCommandMessage(message) || isLimitCompaction(message))
        return false;
      const { projectId } = yield* projections.getThread(threadId);
      const model = resolveProjectSettings(preferences, projectId).settings
        .threadCompactionModelSelection;
      if (
        !model ||
        !resolveTextGenerationSelectionEnabled(preferences, projectId, model.instanceId)
      )
        return false;
      repeatedCompactions.add(runId);
      const messageId = limitCompactionMessageId(threadId, runId);
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:${messageId}`),
        messageId,
        threadId,
        text: IDLE_COMPACTION_TEXT,
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        // An existing reason, so peers decode it and the orchestrator drops it if busy.
        idleCompaction: "beforeCacheExpires",
        dispatchMode: { type: "start_immediately" },
      });
      return true;
    },
    (effect, { id: threadId }) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.compaction-failed", {
            threadId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      ),
  );
  const due = DueHint.make();
  const scope = yield* Effect.scope;
  const providers = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  const sources = Option.getOrUndefined(
    yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources),
  );
  const policy = Option.getOrUndefined(
    yield* Effect.serviceOption(BackgroundPolicy.BackgroundPolicy),
  );
  const launches = Option.getOrUndefined(
    yield* Effect.serviceOption(DelegateLaunches.DelegateLaunches),
  );
  const nextPoll = new Map<ProviderInstanceId, number>();
  const refusalBaselines = new Map<RunId, RefusalProbeBaseline>();
  const logins = new Map<ProviderInstanceId, { auth: ServerProvider["auth"]; at: number }>();
  const switchedAt = new Map<ProviderInstanceId, number>();
  if (providers) {
    for (const provider of yield* providers.getProviders)
      if (provider.auth.status === "authenticated")
        logins.set(provider.instanceId, { auth: provider.auth, at: checkedAt(provider) });
    yield* forkParked(
      Stream.runForEach(providers.streamChanges, (snapshots) => {
        for (const provider of snapshots) {
          if (provider.auth.status !== "authenticated") continue;
          const previous = logins.get(provider.instanceId);
          const at = checkedAt(provider);
          if (previous && !(at > previous.at)) continue;
          const switched = previous && loginChanged(previous.auth, provider.auth);
          if (switched) switchedAt.set(provider.instanceId, at);
          logins.set(provider.instanceId, {
            at,
            auth: switched ? provider.auth : { ...previous?.auth, ...provider.auth },
          });
        }
        return due.invalidate;
      }),
    );
  }
  if (sources) yield* forkParked(Stream.runForEach(sources.streamChanges, () => due.invalidate));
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
    const rows = yield* projections.getLimitRecoveryCandidates({
      trackLive: true,
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
    });
    const snapshots = new Map(
      (providers ? yield* providers.getProviders : []).map((provider) => [
        provider.instanceId,
        provider,
      ]),
    );
    const hubs = sources ? yield* sources.current : [];
    const activeRefusalRunIds = new Set<RunId>();
    const candidates = rows.map((row) => {
      const provider = snapshots.get(row.providerInstanceId);
      const baseline = row.latestRunId ? refusalBaselines.get(row.latestRunId) : undefined;
      const resolved = resolveLimit(
        row,
        provider,
        hubs,
        nowMs,
        switchedAt.get(row.providerInstanceId),
        baseline,
      );
      if (
        row.latestRunId !== null &&
        row.continuation &&
        resolved.live !== "blocked" &&
        resolved.live !== "cleared"
      ) {
        activeRefusalRunIds.add(row.latestRunId);
        if (!baseline) {
          const captured = snapshotRefusalProbe(
            provider,
            hubs,
            row.latestRunModel,
            DateTime.toEpochMillis(failedAt(row)),
          );
          if (captured) refusalBaselines.set(row.latestRunId, captured);
        }
      }
      return { thread: resolved, model: row.latestRunModel };
    });
    for (const runId of refusalBaselines.keys()) {
      if (!activeRefusalRunIds.has(runId)) refusalBaselines.delete(runId);
    }
    const compactConfigured =
      preferences.threadCompactionModelSelection !== null ||
      Object.values(preferences.projectSettingsOverrides).some(
        (project) => project.threadCompactionModelSelection != null,
      );
    const waiting = new Set(launches ? yield* launches.waitingInstances : []);
    let nextWake = Infinity;
    let acted = false;
    for (const { thread, model } of candidates) {
      if (compactConfigured && (yield* compactWithoutMainModel(thread, preferences, now))) {
        acted = true;
        continue;
      }
      const reset = Date.parse(thread.usageLimitResetAt ?? "");
      if (reset > nowMs) nextWake = Math.min(nextWake, reset);
      if (thread.live === "waiting") {
        const windowReset = soonestApplicableWindowReset(
          snapshots.get(thread.providerInstanceId),
          hubs,
          model,
          nowMs,
          DateTime.toEpochMillis(failedAt(thread)),
        );
        if (windowReset !== undefined) nextWake = Math.min(nextWake, windowReset);
      }
      if (
        thread.live === "waiting" ||
        reset > nowMs ||
        (thread.usageLimitResetAt == null &&
          nowMs - DateTime.toEpochMillis(failedAt(thread)) < MAX_OVERDUE_ARM_MS)
      )
        waiting.add(thread.providerInstanceId);
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null) continue;
      if (
        (command.type !== "thread.metadata.update" ||
          thread.limitRecovery?.runId !== thread.latestRunId) &&
        (yield* workflowOwns(thread))
      )
        continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            expected: thread.limitRecovery,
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
    for (const id of nextPoll.keys()) if (!waiting.has(id)) nextPoll.delete(id);
    const refreshOrigins = new Set<string>();
    const allowed = waiting.size > 0 && policy && (yield* policy.shouldRunHostWork);
    for (const id of waiting) {
      const provider = snapshots.get(id);
      if (!provider || !providers) continue;
      const matching = instanceHubs(provider, hubs);
      if (
        !matching.length &&
        (provider.usageLimits?.unavailable?.reason === "unsupported" ||
          provider.usageLimits?.needsUsageAccess)
      )
        continue;
      let poll = nextPoll.get(id) ?? 0;
      if (poll <= nowMs) {
        poll = nowMs + 5 * 60_000;
        nextPoll.set(id, poll);
        if (allowed) {
          if (matching.length && provider.auth.endpoint) refreshOrigins.add(provider.auth.endpoint);
          else yield* providers.refreshUsageLimits(id).pipe(Effect.forkIn(scope));
        }
      }
      nextWake = Math.min(nextWake, poll);
    }
    if (sources && refreshOrigins.size)
      yield* (sources.refreshHubs?.(refreshOrigins) ?? sources.refresh).pipe(Effect.forkIn(scope));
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
        candidate.limitRecovery?.live === "retry" ||
        !(candidate.limitRecovery?.autoResume || candidate.workflowRun !== undefined) ||
        !Number.isFinite(resumeAtMs) ||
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
    yield* due.record(readVersion, Math.min(nextWake, wakeAt ?? Infinity), nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
