import { describe, expect, it } from "@effect/vitest";
import { type LocalJob, LocalJobId, LocalJobSettings } from "@t3tools/contracts/localJobs";
import * as Schema from "effect/Schema";

import { scopeProperties, usedCgroupMemory } from "./LocalJobSandbox.ts";
import {
  capJobResources,
  compareQueued,
  effectiveHostLimits,
  JOB_WARMUP_MS,
  JobLog,
  jobMayStart,
  jobReport,
  MAX_BACKFILL_SKIPS,
  MAX_HOST_SAMPLE_AGE_MS,
  profileLimits,
  resolveRequestedResources,
  selectJobsToStart,
} from "./localJobQueue.ts";

const GiB = 1024 ** 3;
const decodeLocalJobSettings = Schema.decodeSync(LocalJobSettings);

describe("queue order", () => {
  it("runs promoted jobs first, then by priority, then in order of submission", () => {
    const entries = [
      { id: "scheduled", priority: "scheduled", seq: 1, promotedSeq: null },
      { id: "workflow", priority: "workflow", seq: 2, promotedSeq: null },
      { id: "interactive-late", priority: "interactive", seq: 4, promotedSeq: null },
      { id: "interactive", priority: "interactive", seq: 3, promotedSeq: null },
      { id: "promoted-first", priority: "scheduled", seq: 5, promotedSeq: 6 },
      { id: "promoted-last", priority: "scheduled", seq: 7, promotedSeq: 8 },
    ] as const;
    const sorted = [...entries]
      .map((entry) => ({ ...entry, memoryBytes: null, cpuPercent: null }))
      .sort(compareQueued)
      .map((entry) => entry.id);
    expect(sorted).toEqual([
      "promoted-last",
      "promoted-first",
      "interactive",
      "interactive-late",
      "workflow",
      "scheduled",
    ]);
  });
});

describe("granular resources and host limits", () => {
  it("resolves granular memoryGb and cpuCores, falling back to legacy profile and lean defaults", () => {
    expect(resolveRequestedResources({})).toEqual({
      memoryMb: 4096,
      cpuPercent: 200,
      profile: "medium",
    });
    expect(resolveRequestedResources({ memoryGb: 1, cpuCores: 4 })).toEqual({
      memoryMb: 1024,
      cpuPercent: 400,
      profile: "small",
    });
    expect(resolveRequestedResources({ memoryGb: 16, cpuCores: 1.5 })).toEqual({
      memoryMb: 16384,
      cpuPercent: 150,
      profile: "large",
    });
    expect(resolveRequestedResources({ profile: "small", cpuCores: 3 })).toEqual({
      memoryMb: 2048,
      cpuPercent: 300,
      profile: "small",
    });
  });

  it("scales null settings to host RAM (75%) and logical CPUs, while honoring explicit caps", () => {
    const defaults = decodeLocalJobSettings({});
    expect(effectiveHostLimits(defaults, { totalMemoryBytes: 32 * GiB, cpuCores: 12 })).toEqual({
      maxConcurrentJobs: 12,
      memoryBudgetBytes: 24 * GiB,
      memoryBudgetExplicit: false,
      cpuBudgetPercent: 1200,
      cpuBudgetExplicit: false,
    });

    const explicit = decodeLocalJobSettings({
      maxConcurrentJobs: 4,
      memoryBudgetMb: 10240,
      cpuBudgetPercent: 600,
    });
    expect(effectiveHostLimits(explicit, { totalMemoryBytes: 32 * GiB, cpuCores: 12 })).toEqual({
      maxConcurrentJobs: 4,
      memoryBudgetBytes: 10 * GiB,
      memoryBudgetExplicit: true,
      cpuBudgetPercent: 600,
      cpuBudgetExplicit: true,
    });
  });

  it("caps requests to the machine budget so an oversized job can still run alone", () => {
    expect(
      capJobResources(
        { memoryMb: 32768, cpuPercent: 1600 },
        { memoryBudgetBytes: 24 * GiB, cpuBudgetPercent: 1200 },
      ),
    ).toEqual({
      memoryBytes: 24 * GiB,
      cpuPercent: 1200,
    });
    expect(profileLimits("large", { memoryBudgetBytes: 8 * GiB, cpuBudgetPercent: 200 })).toEqual({
      memoryBytes: 8 * GiB,
      cpuPercent: 200,
    });
  });
});

describe("admission", () => {
  const limits = {
    paused: false,
    guardTripped: false,
    maxConcurrentJobs: 4,
    memoryBudgetBytes: 12 * GiB,
    memoryBudgetExplicit: true,
    cpuBudgetPercent: 800,
    cpuBudgetExplicit: true,
  };
  const job = (gib: number, cpu = 200) => ({ memoryBytes: gib * GiB, cpuPercent: cpu });

  it.each([
    ["an idle machine takes any job", job(12), [], limits, true],
    ["a job that fits the memory and CPU budgets starts", job(4, 200), [job(6, 400)], limits, true],
    ["a job over an explicit memory budget waits", job(8, 200), [job(6, 200)], limits, false],
    ["a job over an explicit CPU budget waits", job(2, 400), [job(2, 600)], limits, false],
    [
      "the job count caps admission too",
      job(1, 100),
      [job(1, 100), job(1, 100), job(1, 100), job(1, 100)],
      limits,
      false,
    ],
    ["pause holds an idle machine", job(1), [], { ...limits, paused: true }, false],
    ["the memory guard holds the queue", job(1), [], { ...limits, guardTripped: true }, false],
  ] as const)("%s", (_name, head, running, admission, expected) => {
    expect(jobMayStart(head, running, admission)).toBe(expected);
  });

  it("elastically admits beyond automatic reservations when warm jobs leave live headroom", () => {
    const nowMs = 100_000;
    const warmStart = nowMs - JOB_WARMUP_MS - 5_000;
    const freshSample = nowMs - 2_000;
    const autoLimits = {
      paused: false,
      guardTripped: false,
      maxConcurrentJobs: 12,
      memoryBudgetBytes: 24 * GiB,
      memoryBudgetExplicit: false,
      cpuBudgetPercent: 1200,
      cpuBudgetExplicit: false,
      memoryGuardPercent: 90,
      nowMs,
      host: {
        totalMemoryBytes: 32 * GiB,
        availableMemoryBytes: 22 * GiB,
        cpuCores: 12,
        cpuUtilizationPercent: 25,
        sampledAtMs: freshSample,
      },
    };
    const threeWarmJobs = [
      { memoryBytes: 8 * GiB, cpuPercent: 400, startedAtMs: warmStart },
      { memoryBytes: 8 * GiB, cpuPercent: 400, startedAtMs: warmStart },
      { memoryBytes: 8 * GiB, cpuPercent: 400, startedAtMs: warmStart },
    ];
    // Static budget is 100% reserved (24/24 GiB, 12/12 CPU), yet live CPU is 25% and 22 GiB is free.
    expect(jobMayStart(job(6, 400), threeWarmJobs, autoLimits)).toBe(true);

    // If a running job is still warming up, do not overcommit (prevents thundering herd).
    const withColdJob = [
      ...threeWarmJobs.slice(0, 2),
      { memoryBytes: 8 * GiB, cpuPercent: 400, startedAtMs: nowMs - 5_000 },
    ];
    expect(jobMayStart(job(6, 400), withColdJob, autoLimits)).toBe(false);

    // If live CPU is already busy (80%), wait.
    expect(
      jobMayStart(job(4, 200), threeWarmJobs, {
        ...autoLimits,
        host: { ...autoLimits.host, cpuUtilizationPercent: 80 },
      }),
    ).toBe(false);

    // If live free RAM is tight, wait.
    expect(
      jobMayStart(job(6, 200), threeWarmJobs, {
        ...autoLimits,
        host: { ...autoLimits.host, availableMemoryBytes: 8 * GiB },
      }),
    ).toBe(false);

    // Explicit budgets never overcommit even when live headroom exists.
    expect(
      jobMayStart(job(6, 400), threeWarmJobs, {
        ...autoLimits,
        memoryBudgetExplicit: true,
        cpuBudgetExplicit: true,
      }),
    ).toBe(false);

    // Stale host telemetry never authorizes elastic overcommit.
    expect(
      jobMayStart(job(6, 400), threeWarmJobs, {
        ...autoLimits,
        host: { ...autoLimits.host, sampledAtMs: nowMs - MAX_HOST_SAMPLE_AGE_MS - 1_000 },
      }),
    ).toBe(false);
  });

  it("counts a warm job by its measured use, and one over its reservation by what it took", () => {
    const nowMs = 100_000;
    const warm = (reserved: number, used?: number) => ({
      memoryBytes: reserved * GiB,
      cpuPercent: 100,
      startedAtMs: nowMs - JOB_WARMUP_MS - 5_000,
      ...(used === undefined ? {} : { usedMemoryBytes: used * GiB }),
    });
    const auto = {
      paused: false,
      guardTripped: false,
      maxConcurrentJobs: 12,
      memoryBudgetBytes: 24 * GiB,
      memoryBudgetExplicit: false,
      cpuBudgetPercent: 1200,
      cpuBudgetExplicit: false,
      memoryGuardPercent: 90,
      nowMs,
      host: {
        totalMemoryBytes: 32 * GiB,
        availableMemoryBytes: 26 * GiB,
        cpuCores: 12,
        cpuUtilizationPercent: 30,
        sampledAtMs: nowMs - 1_000,
      },
    };
    // 38 GiB reserved on a 32 GiB host, but the two running jobs hold 2 GiB.
    expect(jobMayStart(job(14, 100), [warm(12, 1), warm(12, 1)], auto)).toBe(true);
    expect(jobMayStart(job(14, 100), [warm(12), warm(12)], auto)).toBe(false);
    expect(
      jobMayStart(job(14, 100), [warm(12, 1), warm(12, 1)], {
        ...auto,
        host: { ...auto.host, availableMemoryBytes: 20 * GiB },
      }),
    ).toBe(false);
    // A new job's use can be measured before the host sample shows it, so it is not free memory.
    expect(
      jobMayStart(job(14, 100), [{ ...warm(12, 12), startedAtMs: nowMs - 8_000 }], {
        ...auto,
        host: { ...auto.host, availableMemoryBytes: 28 * GiB, sampledAtMs: nowMs - 9_000 },
      }),
    ).toBe(false);
    // A 4 GiB reservation that grew to 20 GiB leaves no room in the 24 GiB budget.
    expect(
      jobMayStart(job(6, 100), [warm(4, 20)], {
        ...auto,
        host: { ...auto.host, availableMemoryBytes: 8 * GiB },
      }),
    ).toBe(false);
  });

  it("backfills smaller same-priority jobs without starving a large head or bypassing priority/promote", () => {
    const baseLimits = {
      paused: false,
      guardTripped: false,
      maxConcurrentJobs: 6,
      memoryBudgetBytes: 12 * GiB,
      memoryBudgetExplicit: true,
      cpuBudgetPercent: 800,
      cpuBudgetExplicit: true,
      nowMs: 10_000,
    };
    const running = [{ memoryBytes: 6 * GiB, cpuPercent: 400, startedAtMs: 0 }];
    const makeQueued = (
      id: string,
      gib: number,
      cpu: number,
      overrides: Partial<{
        priority: "interactive" | "workflow" | "scheduled";
        promotedSeq: number | null;
        backfillSkips: number;
      }> = {},
    ) => ({
      id,
      priority: overrides.priority ?? ("interactive" as const),
      seq: 1,
      promotedSeq: overrides.promotedSeq ?? null,
      backfillSkips: overrides.backfillSkips ?? 0,
      memoryBytes: gib * GiB,
      cpuPercent: cpu,
    });

    const large = makeQueued("large", 10, 400);
    const small1 = makeQueued("small1", 2, 100);
    const small2 = makeQueued("small2", 2, 100);
    const scheduled = makeQueued("sched", 1, 100, { priority: "scheduled" });
    const picked = selectJobsToStart([large, small1, small2, scheduled], running, baseLimits);
    expect(picked.start.map((item) => item.id)).toEqual(["small1", "small2"]);
    expect(picked.skipped.get(large)).toBe(2);

    // Once the large head hits MAX_BACKFILL_SKIPS, further small jobs wait so it never starves.
    const starvingLarge = makeQueued("large", 10, 400, { backfillSkips: MAX_BACKFILL_SKIPS });
    expect(selectJobsToStart([starvingLarge, small1], running, baseLimits).start).toEqual([]);

    // A promoted head is never jumped.
    const promotedLarge = makeQueued("large", 10, 400, { promotedSeq: 99 });
    expect(selectJobsToStart([promotedLarge, small1], running, baseLimits).start).toEqual([]);
  });
});

it("counts a job's RAM and swap but not its page cache", () => {
  const stat =
    "anon 300\ninactive_file 400\nactive_file 200\nslab_reclaimable 50\nzswap 20\nswapcached 30\n";
  expect(usedCgroupMemory("1000\n", "70\n", stat)).toBe(370);
});

describe("systemd scope properties", () => {
  it("weighs CPU and never limits memory", () => {
    expect(
      scopeProperties({ cpuPercent: 200, supportsOomPolicy: true, supportsCpuWeight: true }),
    ).toEqual([
      "--property=TimeoutStopSec=5s",
      "--property=CPUWeight=200",
      "--property=OOMPolicy=kill",
    ]);
    expect(
      scopeProperties({ cpuPercent: 400, supportsOomPolicy: false, supportsCpuWeight: false }),
    ).toEqual(["--property=TimeoutStopSec=5s"]);
  });
});

describe("job log and report", () => {
  it("keeps only the tail within its limit", () => {
    const log = new JobLog(32);
    log.append("first line that is dropped\n");
    log.append("second\n");
    log.append("third\n");
    expect(log.truncated).toBe(true);
    expect(log.totalBytes).toBe(40);
    expect(log.tail(10)).toBe("second\nthird");
    expect(log.tail(10, "thi")).toBe("third");
  });

  const failed = (overrides: Partial<LocalJob>): LocalJob => ({
    id: LocalJobId.make("job_test"),
    command: "scripts/verify",
    label: null,
    cwd: "/home/user/app",
    priority: "interactive",
    profile: "medium",
    status: "failed",
    endReason: "exit",
    threadId: null,
    projectId: null,
    queuePosition: null,
    promoted: false,
    memoryLimitBytes: 4 * GiB,
    cpuLimitPercent: 200,
    timeoutMinutes: 60,
    exitCode: 1,
    signal: null,
    logBytes: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-01T00:04:12.000Z",
    ...overrides,
  });

  it("tells the agent the exit code, the error lines and where the full log is", () => {
    const log = new JobLog(64 * 1024);
    log.append("FAIL src/a.test.ts > adds\n");
    for (let line = 0; line < 50; line++) log.append(`noise ${line}\n`);
    const report = jobReport(failed({}), log);
    expect(report).toContain("failed with exit code 1 after 4m12s");
    expect(report).toContain("FAIL src/a.test.ts > adds");
    expect(report).toContain("noise 49");
    expect(report).toContain("action `log`, jobId `job_test`");
  });

  it("says what a job really used next to its estimate", () => {
    const log = new JobLog(1024);
    expect(
      jobReport(failed({ status: "succeeded", endReason: null, memoryPeakBytes: 5 * GiB }), log),
    ).toContain("Peak memory 5 GB, estimated 4 GB.");
    const timedOut = failed({ endReason: "timeout", exitCode: null, memoryPeakBytes: 29 * GiB });
    expect(jobReport(timedOut, log)).toContain("swap may have slowed it down");
  });
});
