// oxlint-disable effecttsgo/node-builtin-import -- job ids and the machine's RAM/CPU size come from the host.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  type LocalJob,
  type LocalJobEndReason,
  LocalJobError,
  LocalJobId,
  type LocalJobLog,
  type LocalJobPriority,
  type LocalJobProfile,
  type LocalJobQueueSnapshot,
  type LocalJobSettings,
} from "@t3tools/contracts/localJobs";
import { type ProjectId, type ThreadId, type RunId } from "@t3tools/contracts/baseSchemas";
import type { PendingBackgroundWorkLocalJob } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostHealthService from "../hostHealth/HostHealthService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { subscribeBeforeSnapshotWithoutMutex } from "../utils/subscribeBeforeSnapshot.ts";
import * as LocalJobSandbox from "./LocalJobSandbox.ts";
import {
  capJobResources,
  compareQueued,
  effectiveHostLimits,
  JobLog,
  jobReport,
  type LiveHostResources,
  resolveRequestedResources,
  selectJobsToStart,
} from "./localJobQueue.ts";

export interface LocalJobSubmission {
  readonly command: string;
  readonly cwd: string;
  readonly label?: string | undefined;
  readonly memoryGb?: number | undefined;
  readonly cpuCores?: number | undefined;
  readonly profile?: LocalJobProfile | undefined;
  readonly priority?: LocalJobPriority | undefined;
  readonly timeoutMinutes: number;
  readonly threadId?: ThreadId | undefined;
  readonly sourceRunId?: RunId | undefined;
  readonly projectId?: ProjectId | undefined;
  /** Holds the call until the job ends or this passes; a job that ends meanwhile wakes no thread. */
  readonly waitFor?: Duration.Input | undefined;
}

/** A finished job, for the reactor that wakes its thread. */
export interface LocalJobCompletion {
  readonly job: LocalJob;
  readonly sourceRunId?: RunId | undefined;
  readonly report: string;
  readonly delivered: Effect.Effect<void>;
}

export type LocalJobCanceller = "user" | "agent" | "thread";

export class LocalJobRunner extends Context.Service<
  LocalJobRunner,
  {
    readonly submit: (input: LocalJobSubmission) => Effect.Effect<LocalJob>;
    readonly get: (jobId: LocalJobId) => Effect.Effect<LocalJob, LocalJobError>;
    /** The job once it ends, or none after `timeout`. A job that ends meanwhile wakes no thread. */
    readonly awaitEnd: (
      jobId: LocalJobId,
      timeout: Duration.Input,
    ) => Effect.Effect<Option.Option<LocalJob>, LocalJobError>;
    readonly report: (jobId: LocalJobId) => Effect.Effect<string, LocalJobError>;
    readonly log: (input: {
      readonly jobId: LocalJobId;
      readonly tailLines?: number | undefined;
      readonly match?: string | undefined;
    }) => Effect.Effect<LocalJobLog, LocalJobError>;
    readonly cancel: (
      jobId: LocalJobId,
      by: LocalJobCanceller,
    ) => Effect.Effect<LocalJob, LocalJobError>;
    /** Moves a queued job to the head of the queue. */
    readonly promote: (jobId: LocalJobId) => Effect.Effect<LocalJob, LocalJobError>;
    readonly cancelThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly threadJobs: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<LocalJob>>;
    /** Active, queued, or wake-pending jobs by thread, read without acquiring the runner lock. */
    readonly pendingThreadJobs: (
      threadId?: ThreadId,
    ) => Effect.Effect<ReadonlyMap<ThreadId, ReadonlyArray<PendingBackgroundWorkLocalJob>>>;
    /** A thread waits through delivery. A run waits only for jobs still executing at reply time. */
    readonly hasWakeForRun: (
      threadId: ThreadId,
      runId?: RunId,
      at?: DateTime.Utc,
    ) => Effect.Effect<boolean>;
    readonly snapshot: Effect.Effect<LocalJobQueueSnapshot>;
    readonly hostResources: Effect.Effect<LiveHostResources>;
    readonly subscribe: Effect.Effect<
      {
        readonly latest: LocalJobQueueSnapshot;
        readonly changes: Stream.Stream<LocalJobQueueSnapshot>;
      },
      never,
      Scope.Scope
    >;
    /** Jobs that ended for a thread that should hear about it. */
    readonly completions: Stream.Stream<LocalJobCompletion>;
  }
>()("t3/localJobs/LocalJobRunner") {}

const LOG_LIMIT_BYTES = 256 * 1024;
const FINISHED_KEPT = 30;
const RECENT_IN_SNAPSHOT = 10;
const DEFAULT_TAIL_LINES = 200;
const TICK_INTERVAL = Duration.seconds(5);
const KILL_GRACE = Duration.seconds(5);

interface JobRecord {
  job: Omit<LocalJob, "queuePosition" | "logBytes">;
  readonly requestedMemoryMb: number;
  readonly requestedCpuPercent: number;
  readonly sourceRunId?: RunId | undefined;
  readonly seq: number;
  promotedSeq: number | null;
  backfillSkips: number;
  startedAtMs?: number | undefined;
  usedMemoryBytes?: number | undefined;
  readonly log: JobLog;
  readonly ended: Deferred.Deferred<LocalJob>;
  fiber: Fiber.Fiber<void> | null;
  unit: string | null;
  /** What stopped it, when something did. */
  stoppedBy: { readonly reason: LocalJobEndReason; readonly by?: LocalJobCanceller } | null;
  waiters: number;
  announced?: boolean;
}

const isFinished = (record: JobRecord) =>
  record.job.status !== "queued" && record.job.status !== "running";

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const sandbox = yield* LocalJobSandbox.LocalJobSandbox;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const hostHealth = yield* HostHealthService.HostHealthService;
  const layerScope = yield* Effect.scope;

  const records = new Map<string, JobRecord>();
  const pendingWakes = new Map<LocalJobId, ThreadId>();
  const lock = yield* Semaphore.make(1);
  let seq = 0;
  let memoryUsedPercent: number | null = null;
  let liveHost: LiveHostResources = {
    totalMemoryBytes: NodeOS.totalmem(),
    availableMemoryBytes: null,
    cpuCores: Math.max(1, NodeOS.cpus().length),
    cpuUtilizationPercent: null,
    sampledAtMs: null,
  };

  const changes = yield* PubSub.sliding<LocalJobQueueSnapshot>(8);
  const completionsHub = yield* PubSub.unbounded<LocalJobCompletion>();

  const readSettings = settingsService.getSettings.pipe(
    Effect.map((settings) => settings.localJobs),
    Effect.orElseSucceed((): LocalJobSettings => DEFAULT_SERVER_SETTINGS.localJobs),
  );

  const limitsOf = (settings: LocalJobSettings) =>
    effectiveHostLimits(settings, {
      totalMemoryBytes:
        liveHost.totalMemoryBytes > 0 ? liveHost.totalMemoryBytes : NodeOS.totalmem(),
      cpuCores: liveHost.cpuCores > 0 ? liveHost.cpuCores : Math.max(1, NodeOS.cpus().length),
    });

  const guardTripped = (settings: LocalJobSettings) =>
    settings.memoryGuardPercent !== null &&
    memoryUsedPercent !== null &&
    memoryUsedPercent >= settings.memoryGuardPercent;

  const reservation = (record: JobRecord) => ({
    memoryBytes: record.job.memoryLimitBytes,
    cpuPercent: record.job.cpuLimitPercent,
  });

  const queuedInOrder = () =>
    [...records.values()]
      .filter((record) => record.job.status === "queued")
      .sort((left, right) =>
        compareQueued(
          { ...left.job, seq: left.seq, promotedSeq: left.promotedSeq, ...reservation(left) },
          { ...right.job, seq: right.seq, promotedSeq: right.promotedSeq, ...reservation(right) },
        ),
      );

  /** Limits follow the current budget until the job starts. */
  const applyLimits = (record: JobRecord, budget: ReturnType<typeof limitsOf>) => {
    const capped = capJobResources(
      { memoryMb: record.requestedMemoryMb, cpuPercent: record.requestedCpuPercent },
      budget,
    );
    record.job = {
      ...record.job,
      memoryLimitBytes: capped.memoryBytes,
      cpuLimitPercent: capped.cpuPercent,
    };
  };

  const running = () => [...records.values()].filter((record) => record.job.status === "running");

  const view = (record: JobRecord, queue: ReadonlyArray<JobRecord>): LocalJob => {
    const index = record.job.status === "queued" ? queue.indexOf(record) : -1;
    return {
      ...record.job,
      queuePosition: index === -1 ? null : index + 1,
      logBytes: record.log.totalBytes,
    };
  };

  const viewOne = (record: JobRecord) => view(record, queuedInOrder());

  const buildSnapshot = (settings: LocalJobSettings): LocalJobQueueSnapshot => {
    const queue = queuedInOrder();
    const active = running();
    const effective = limitsOf(settings);
    const finished = [...records.values()]
      .filter(isFinished)
      .sort((left, right) => right.seq - left.seq)
      .slice(0, RECENT_IN_SNAPSHOT);
    return {
      enforcement: sandbox.enforcement,
      paused: settings.paused,
      maxConcurrentJobs: effective.maxConcurrentJobs,
      memoryBudgetBytes: effective.memoryBudgetBytes,
      memoryReservedBytes: active.reduce(
        (sum, record) => sum + (record.job.memoryLimitBytes ?? 0),
        0,
      ),
      cpuBudgetPercent: effective.cpuBudgetPercent,
      cpuReservedPercent: active.reduce(
        (sum, record) => sum + (record.job.cpuLimitPercent ?? 0),
        0,
      ),
      memoryGuard: {
        limitPercent: settings.memoryGuardPercent,
        usedPercent: memoryUsedPercent === null ? null : Math.round(memoryUsedPercent),
        tripped: guardTripped(settings),
      },
      running: active.map((record) => view(record, queue)),
      queued: queue.map((record) => view(record, queue)),
      recent: finished.map((record) => view(record, queue)),
    };
  };

  const measureJobs = Effect.gen(function* () {
    const active = running();
    const used = yield* sandbox.measureMemory(
      active.flatMap((record) => (record.unit === null ? [] : [record.unit])),
    );
    for (const record of active) {
      const bytes = record.unit === null ? undefined : used.get(record.unit);
      if (bytes === undefined) continue;
      record.usedMemoryBytes = bytes;
      record.job = {
        ...record.job,
        memoryPeakBytes: Math.max(record.job.memoryPeakBytes ?? 0, bytes),
      };
    }
  });

  const configureSlice = Effect.flatMap(readSettings, (settings) =>
    sandbox.configureSlice({
      cpuQuotaPercent: settings.cpuBudgetPercent,
      memoryHighBytes: limitsOf(settings).memoryBudgetBytes,
    }),
  );

  const snapshot = Effect.flatMap(readSettings, (settings) =>
    lock.withPermits(1)(Effect.sync(() => buildSnapshot(settings))),
  );

  // Memory use and log sizes move all the time; only what the queue does is worth a broadcast.
  const snapshotKey = (next: LocalJobQueueSnapshot) =>
    [
      next.paused,
      next.maxConcurrentJobs,
      next.memoryBudgetBytes,
      next.cpuBudgetPercent,
      next.memoryGuard.limitPercent,
      next.memoryGuard.tripped,
      ...[...next.running, ...next.queued, ...next.recent].map(
        (job) =>
          `${job.id}:${job.status}:${job.queuePosition}:${job.promoted}:${job.memoryLimitBytes}:${job.cpuLimitPercent}`,
      ),
      ...Array.from(pendingWakes.keys())
        .sort()
        .map((id) => `wake:${id}`),
    ].join("|");

  let lastPublished = "";
  // Published under the lock so subscribers never see an older snapshot after a newer one.
  const publish = Effect.flatMap(readSettings, (settings) =>
    lock.withPermits(1)(
      Effect.suspend(() => {
        const next = buildSnapshot(settings);
        const key = snapshotKey(next);
        if (key === lastPublished) return Effect.void;
        lastPublished = key;
        return PubSub.publish(changes, next);
      }),
    ),
  );

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const pruneFinished = () => {
    const finished = [...records.values()].filter(isFinished).sort((a, b) => a.seq - b.seq);
    for (const record of finished.slice(0, Math.max(0, finished.length - FINISHED_KEPT))) {
      records.delete(record.job.id);
    }
  };

  const sampleHostHealth = hostHealth.latest.pipe(
    Effect.tap((health) =>
      Effect.sync(() => {
        const total = health.memory.totalBytes;
        memoryUsedPercent =
          total > 0 ? ((total - health.memory.availableBytes) / total) * 100 : null;
        liveHost = {
          totalMemoryBytes: total > 0 ? total : NodeOS.totalmem(),
          availableMemoryBytes: total > 0 ? health.memory.availableBytes : null,
          cpuCores:
            health.metadata.cpuCores > 0
              ? health.metadata.cpuCores
              : Math.max(1, NodeOS.cpus().length),
          cpuUtilizationPercent: health.cpu.utilizationPercent,
          sampledAtMs: health.sampledAt > 0 ? health.sampledAt : null,
        };
      }),
    ),
    Effect.ignore,
  );

  /** Wakes the job's thread unless someone is waiting on the call or the thread itself stopped it. */
  const shouldAnnounce = (record: JobRecord) =>
    record.job.threadId !== null &&
    record.waiters === 0 &&
    record.stoppedBy?.reason !== "shutdown" &&
    record.stoppedBy?.by !== "agent" &&
    record.stoppedBy?.by !== "thread";

  const announce = (record: JobRecord, job: LocalJob) => {
    const delivered = Effect.sync(() => pendingWakes.delete(job.id)).pipe(
      Effect.flatMap((removed) => (removed ? publish : Effect.void)),
    );
    record.announced = shouldAnnounce(record);
    return record.announced
      ? PubSub.publish(completionsHub, {
          job,
          sourceRunId: record.sourceRunId,
          report: jobReport(job, record.log),
          delivered,
        })
      : delivered;
  };

  const finish = Effect.fn("LocalJobRunner.finish")(function* (
    record: JobRecord,
    outcome: {
      readonly status: LocalJob["status"];
      readonly endReason: LocalJobEndReason | null;
      readonly exitCode: number | null;
      readonly signal: string | null;
    },
  ) {
    const endedAt = yield* nowIso;
    const job = yield* lock.withPermits(1)(
      Effect.sync(() => {
        // A job interrupted before its fiber started is finished by `cancel` instead.
        if (isFinished(record)) return null;
        record.job = { ...record.job, ...outcome, endedAt };
        record.fiber = null;
        pruneFinished();
        return viewOne(record);
      }),
    );
    if (job === null) return;
    yield* Deferred.succeed(record.ended, job);
    yield* announce(record, job);
  });

  const runJob = Effect.fn("LocalJobRunner.runJob")(function* (record: JobRecord) {
    // Cancelled between leaving the queue and this fiber starting.
    if (record.stoppedBy !== null) {
      return yield* finish(record, {
        status: "cancelled",
        endReason: "cancelled",
        exitCode: null,
        signal: null,
      });
    }
    const wrapped = sandbox.wrap({
      jobId: record.job.id,
      command: record.job.command,
      cpuPercent: record.job.cpuLimitPercent,
    });
    record.unit = wrapped.unit ?? null;
    const status = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(wrapped.command, wrapped.args, {
            cwd: record.job.cwd,
            ...(wrapped.env === undefined ? {} : { env: wrapped.env, extendEnv: true }),
            stdin: "ignore",
            forceKillAfter: KILL_GRACE,
          }),
        );
        const drain = yield* handle.all.pipe(
          Stream.decodeText(),
          Stream.runForEach((text) => Effect.sync(() => record.log.append(text))),
          Effect.ignore,
          Effect.forkScoped,
        );
        const exitStatus = yield* handle.exitStatus;
        yield* Fiber.join(drain).pipe(Effect.timeout("2 seconds"), Effect.ignore);
        return exitStatus;
      }),
    ).pipe(Effect.timeoutOption(Duration.minutes(record.job.timeoutMinutes)), Effect.exit);
    const exit =
      Exit.isSuccess(status) && Option.isSome(status.value) ? status.value.value : undefined;
    const exitCode = exit?._tag === "Exited" ? exit.code : null;
    const signal = exit?._tag === "Signaled" ? exit.signal : null;
    // Asked before stopping the scope, which removes its cgroup and its OOM count.
    const oom =
      exit !== undefined &&
      exitCode !== 0 &&
      record.unit !== null &&
      (yield* sandbox.oomKilled(record.unit, signal === "SIGKILL" || exitCode === 137));
    if (record.unit !== null) yield* sandbox.stop(record.unit);
    if (Exit.isFailure(status)) {
      record.log.append(`\n[iglo.code] The job could not start.\n`);
      return yield* finish(record, {
        status: "failed",
        endReason: "spawn",
        exitCode: null,
        signal: null,
      });
    }
    if (exit === undefined) {
      record.stoppedBy = { reason: "timeout" };
      return yield* finish(record, {
        status: "failed",
        endReason: "timeout",
        exitCode: null,
        signal: null,
      });
    }
    if (exitCode === 0) {
      return yield* finish(record, { status: "succeeded", endReason: null, exitCode, signal });
    }
    return yield* finish(record, {
      status: "failed",
      endReason: oom ? "oom" : signal !== null ? "signal" : "exit",
      exitCode,
      signal,
    });
  });

  const launch = (record: JobRecord) =>
    runJob(record).pipe(
      Effect.onInterrupt(() =>
        Effect.suspend(() => {
          // Only server shutdown interrupts a job without saying why.
          record.stoppedBy ??= { reason: "shutdown" };
          const reason = record.stoppedBy.reason;
          return finish(record, {
            status: reason === "cancelled" ? "cancelled" : "failed",
            endReason: reason,
            exitCode: null,
            signal: null,
          });
        }).pipe(
          Effect.andThen(() => (record.unit === null ? Effect.void : sandbox.stop(record.unit))),
        ),
      ),
      Effect.andThen(pumpAndPublish),
      Effect.forkIn(layerScope),
    );

  /** Starts every job the machine can fit, backfilling smaller same-priority jobs safely. */
  const pump = Effect.gen(function* () {
    const settings = yield* readSettings;
    yield* configureSlice;
    const nowMs = yield* Clock.currentTimeMillis;
    const startedAt = yield* nowIso;
    // Forked under the lock, so `cancel` never sees a running job without its fiber.
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const effective = limitsOf(settings);
        const limits = {
          paused: settings.paused,
          guardTripped: guardTripped(settings),
          maxConcurrentJobs: effective.maxConcurrentJobs,
          memoryBudgetBytes: effective.memoryBudgetBytes,
          memoryBudgetExplicit: effective.memoryBudgetExplicit,
          cpuBudgetPercent: effective.cpuBudgetPercent,
          cpuBudgetExplicit: effective.cpuBudgetExplicit,
          memoryGuardPercent: settings.memoryGuardPercent,
          host: liveHost,
          nowMs,
        };
        const queue = queuedInOrder();
        for (const record of queue) applyLimits(record, effective);
        const entries = queue.map((record) => ({
          record,
          priority: record.job.priority,
          seq: record.seq,
          promotedSeq: record.promotedSeq,
          backfillSkips: record.backfillSkips,
          ...reservation(record),
        }));
        const active = running().map((record) => ({
          ...reservation(record),
          startedAtMs: record.startedAtMs,
          usedMemoryBytes: record.usedMemoryBytes,
        }));
        const { start, skipped } = selectJobsToStart(entries, active, limits);
        for (const [entry, count] of skipped) {
          entry.record.backfillSkips += count;
        }
        for (const entry of start) {
          entry.record.job = { ...entry.record.job, status: "running", startedAt };
          entry.record.startedAtMs = nowMs;
          entry.record.fiber = yield* launch(entry.record);
        }
      }),
    );
  });

  const pumpAndPublish: Effect.Effect<void> = Effect.suspend(() =>
    pump.pipe(Effect.andThen(publish)),
  );

  const find = (jobId: LocalJobId) =>
    Effect.suspend(() => {
      const record = records.get(jobId);
      return record === undefined
        ? Effect.fail(new LocalJobError({ reason: "not_found", jobId }))
        : Effect.succeed(record);
    });

  const submit: LocalJobRunner["Service"]["submit"] = Effect.fn("LocalJobRunner.submit")(
    function* (input) {
      const settings = yield* readSettings;
      const createdAt = yield* nowIso;
      // Reading HostHealthService.latest is an in-memory ref read; refresh before admission even if
      // the memory guard is off and the periodic tick was skipped while idle.
      yield* sampleHostHealth;
      const requested = resolveRequestedResources({
        memoryGb: input.memoryGb,
        cpuCores: input.cpuCores,
        profile: input.profile,
      });
      const id = LocalJobId.make(`job_${NodeCrypto.randomUUID()}`);
      const ended = yield* Deferred.make<LocalJob>();
      const record: JobRecord = {
        requestedMemoryMb: requested.memoryMb,
        requestedCpuPercent: requested.cpuPercent,
        sourceRunId: input.sourceRunId,
        job: {
          id,
          command: input.command,
          label: input.label?.trim() || null,
          cwd: input.cwd,
          priority: input.priority ?? "interactive",
          profile: requested.profile,
          status: "queued",
          endReason: null,
          threadId: input.threadId ?? null,
          projectId: input.projectId ?? null,
          promoted: false,
          memoryLimitBytes: null,
          cpuLimitPercent: null,
          timeoutMinutes: input.timeoutMinutes,
          exitCode: null,
          signal: null,
          createdAt,
          startedAt: null,
          endedAt: null,
        },
        seq: ++seq,
        promotedSeq: null,
        backfillSkips: 0,
        log: new JobLog(LOG_LIMIT_BYTES),
        ended,
        fiber: null,
        unit: null,
        stoppedBy: null,
        waiters: input.waitFor === undefined ? 0 : 1,
      };
      applyLimits(record, limitsOf(settings));
      yield* lock.withPermits(1)(
        Effect.sync(() => {
          records.set(id, record);
          if (input.threadId) pendingWakes.set(id, input.threadId);
        }),
      );
      yield* Effect.annotateCurrentSpan({
        "job.id": id,
        "job.memoryMb": requested.memoryMb,
        "job.cpuPercent": requested.cpuPercent,
      });
      yield* pumpAndPublish;
      if (input.waitFor !== undefined) yield* holdUntilEnd(record, input.waitFor);
      return yield* lock.withPermits(1)(Effect.sync(() => viewOne(record)));
    },
  );

  /** Releases one waiter taken by the caller. */
  const holdUntilEnd = (record: JobRecord, timeout: Duration.Input) =>
    Deferred.await(record.ended).pipe(
      Effect.timeoutOption(timeout),
      Effect.ensuring(Effect.sync(() => (record.waiters -= 1))),
      // The job may have ended, sparing the wake for this waiter, just as the timeout fired.
      Effect.filterOrElse(Option.isSome, () =>
        Effect.flatMap(Deferred.isDone(record.ended), (done) =>
          done ? Effect.asSome(Deferred.await(record.ended)) : Effect.succeedNone,
        ),
      ),
    );

  const get: LocalJobRunner["Service"]["get"] = (jobId) =>
    find(jobId).pipe(
      Effect.flatMap((record) => lock.withPermits(1)(Effect.sync(() => viewOne(record)))),
    );

  const awaitEnd: LocalJobRunner["Service"]["awaitEnd"] = Effect.fn("LocalJobRunner.awaitEnd")(
    function* (jobId, timeout) {
      const record = yield* find(jobId);
      record.waiters += 1;
      return yield* holdUntilEnd(record, timeout);
    },
  );

  const stopJobs = Effect.fn("LocalJobRunner.stopJobs")(function* (
    matches: (record: JobRecord) => boolean,
    by: LocalJobCanceller,
  ) {
    const endedAt = yield* nowIso;
    // Remove the entire thread's queue before interrupting a process can free a slot.
    const stopped = yield* lock.withPermits(1)(
      Effect.sync(() => {
        const open = [...records.values()].filter(
          (record) => matches(record) && !isFinished(record) && record.stoppedBy === null,
        );
        for (const record of open) {
          record.stoppedBy = { reason: "cancelled", by };
          if (record.job.status === "queued")
            record.job = { ...record.job, status: "cancelled", endReason: "cancelled", endedAt };
        }
        pruneFinished();
        return open;
      }),
    );
    yield* Effect.forEach(
      stopped,
      (record) =>
        Effect.gen(function* () {
          if (record.job.startedAt === null) {
            const job = viewOne(record);
            yield* Deferred.succeed(record.ended, job);
            yield* announce(record, job);
          } else if (record.fiber !== null) {
            yield* Fiber.interrupt(record.fiber);
            yield* finish(record, {
              status: "cancelled",
              endReason: "cancelled",
              exitCode: null,
              signal: null,
            });
          }
        }),
      { discard: true, concurrency: "unbounded" },
    );
    if (stopped.length > 0) yield* pumpAndPublish;
    return stopped;
  }, Effect.uninterruptible);

  const cancel: LocalJobRunner["Service"]["cancel"] = Effect.fn("LocalJobRunner.cancel")(
    function* (jobId, by) {
      const record = yield* find(jobId);
      const stopped = yield* stopJobs((candidate) => candidate === record, by);
      if (stopped.length === 0)
        return yield* new LocalJobError({ reason: "not_cancellable", jobId });
      return viewOne(record);
    },
  );

  const promote: LocalJobRunner["Service"]["promote"] = Effect.fn("LocalJobRunner.promote")(
    function* (jobId) {
      const record = yield* find(jobId);
      const promoted = yield* lock.withPermits(1)(
        Effect.sync(() => {
          if (record.job.status !== "queued") return false;
          record.promotedSeq = ++seq;
          record.job = { ...record.job, promoted: true };
          return true;
        }),
      );
      if (!promoted) return yield* new LocalJobError({ reason: "not_queued", jobId });
      yield* pumpAndPublish;
      return yield* get(jobId);
    },
  );

  const log: LocalJobRunner["Service"]["log"] = Effect.fn("LocalJobRunner.log")(function* (input) {
    const record = yield* find(input.jobId);
    return {
      jobId: record.job.id,
      status: record.job.status,
      text: record.log.tail(input.tailLines ?? DEFAULT_TAIL_LINES, input.match),
      totalBytes: record.log.totalBytes,
      truncated: record.log.truncated,
    } satisfies LocalJobLog;
  });

  const report: LocalJobRunner["Service"]["report"] = Effect.fn("LocalJobRunner.report")(
    function* (jobId) {
      const record = yield* find(jobId);
      return jobReport(yield* get(jobId), record.log);
    },
  );

  const threadJobs: LocalJobRunner["Service"]["threadJobs"] = (threadId) =>
    lock.withPermits(1)(
      Effect.sync(() => {
        const queue = queuedInOrder();
        return [...records.values()]
          .filter((record) => record.job.threadId === threadId)
          .sort((left, right) => right.seq - left.seq)
          .map((record) => view(record, queue));
      }),
    );

  const cancelThread: LocalJobRunner["Service"]["cancelThread"] = Effect.fn(
    "LocalJobRunner.cancelThread",
  )(function* (threadId) {
    yield* stopJobs((record) => record.job.threadId === threadId, "thread");
  });

  // Live host CPU/memory and settings can let a waiting job start; recheck while any job waits.
  yield* Effect.gen(function* () {
    const waiting = yield* lock.withPermits(1)(
      Effect.sync(() => [...records.values()].some((record) => record.job.status === "queued")),
    );
    const settings = yield* readSettings;
    if (running().length > 0) {
      yield* measureJobs;
      yield* configureSlice;
    }
    if (!waiting && settings.memoryGuardPercent === null) return;
    yield* sampleHostHealth;
    // With nothing waiting this only shows the guard tripping or clearing.
    yield* pumpAndPublish;
  }).pipe(Effect.repeat(Schedule.spaced(TICK_INTERVAL)), Effect.forkScoped);

  yield* settingsService.streamChanges.pipe(
    Stream.runForEach(() => pumpAndPublish),
    Effect.forkScoped,
  );

  const pendingThreadJobs: LocalJobRunner["Service"]["pendingThreadJobs"] = (threadId) =>
    Effect.sync(() => {
      const matched: Array<JobRecord> = [];
      let hasQueued = false;
      for (const record of records.values()) {
        const owner = record.job.threadId;
        if (owner === null) continue;
        if (threadId !== undefined && owner !== threadId) continue;
        if (isFinished(record) && !pendingWakes.has(record.job.id)) continue;
        if (record.job.status === "queued") hasQueued = true;
        matched.push(record);
      }
      if (matched.length === 0) return new Map();
      const queue = hasQueued ? queuedInOrder() : [];
      const rank = (record: JobRecord) =>
        record.job.status === "running" ? 0 : record.job.status === "queued" ? 1 : 2;
      const byThread = new Map<ThreadId, Array<JobRecord>>();
      for (const record of matched) {
        const owner = record.job.threadId!;
        const list = byThread.get(owner) ?? [];
        list.push(record);
        byThread.set(owner, list);
      }
      const result = new Map<ThreadId, ReadonlyArray<PendingBackgroundWorkLocalJob>>();
      for (const [owner, list] of byThread) {
        list.sort((left, right) => {
          const rankDiff = rank(left) - rank(right);
          if (rankDiff !== 0) return rankDiff;
          if (left.job.status === "queued" && right.job.status === "queued") {
            return queue.indexOf(left) - queue.indexOf(right);
          }
          return left.seq - right.seq;
        });
        result.set(
          owner,
          list.map((record) => {
            const index = record.job.status === "queued" ? queue.indexOf(record) : -1;
            return {
              id: record.job.id,
              command: record.job.command,
              label: record.job.label,
              status: record.job.status,
              queuePosition: index === -1 ? null : index + 1,
              sourceRunId: record.sourceRunId,
            };
          }),
        );
      }
      return result;
    });

  return LocalJobRunner.of({
    submit,
    get,
    awaitEnd,
    report,
    log,
    cancel,
    promote,
    cancelThread,
    threadJobs,
    pendingThreadJobs,
    hasWakeForRun: Effect.fn("LocalJobRunner.hasWakeForRun")((threadId, runId, at) =>
      Effect.sync(() => {
        if (runId === undefined) return Array.from(pendingWakes.values()).includes(threadId);
        const asOf = at && DateTime.formatIso(at);
        for (const record of records.values()) {
          const { job } = record;
          if (job.threadId !== threadId || record.sourceRunId !== runId) continue;
          if (asOf && job.createdAt > asOf) continue;
          if (job.endedAt !== null && (!asOf || job.endedAt <= asOf)) continue;
          if (record.announced ?? shouldAnnounce(record)) return true;
        }
        return false;
      }),
    ),
    snapshot,
    hostResources: sampleHostHealth.pipe(
      Effect.as(undefined),
      Effect.flatMap(() => Effect.sync(() => liveHost)),
    ),
    subscribe: subscribeBeforeSnapshotWithoutMutex(changes, snapshot),
    completions: Stream.fromPubSub(completionsHub),
  });
});

export const layer = Layer.effect(LocalJobRunner, make);

export const layerLive = layer.pipe(Layer.provide(LocalJobSandbox.layer));
