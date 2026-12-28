import { describe, expect, it } from "@effect/vitest";
import { type LocalJob, LocalJobId } from "@t3tools/contracts/localJobs";

import { scopeProperties } from "./LocalJobSandbox.ts";
import { compareQueued, headMayStart, JobLog, jobReport, profileLimits } from "./localJobQueue.ts";

const GiB = 1024 ** 3;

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

describe("admission", () => {
  const limits = {
    paused: false,
    guardTripped: false,
    maxConcurrentJobs: 2,
    memoryBudgetBytes: 8 * GiB,
    cpuBudgetPercent: null,
  };
  const job = (gib: number) => ({ memoryBytes: gib * GiB, cpuPercent: 200 });

  it.each([
    ["an idle machine takes any job", job(8), [], limits, true],
    ["a job that fits the memory budget starts", job(2), [job(6)], limits, true],
    ["a job over the memory budget waits", job(6), [job(6)], limits, false],
    ["the job count caps a cgroup machine too", job(1), [job(1), job(1)], limits, false],
    [
      "a count-only machine ignores memory",
      { memoryBytes: null, cpuPercent: null },
      [{ memoryBytes: null, cpuPercent: null }],
      { ...limits, memoryBudgetBytes: null },
      true,
    ],
    ["pause holds an idle machine", job(1), [], { ...limits, paused: true }, false],
    ["the memory guard holds the queue", job(1), [], { ...limits, guardTripped: true }, false],
    [
      "a CPU budget waits like memory",
      job(1),
      [job(1)],
      { ...limits, cpuBudgetPercent: 300 },
      false,
    ],
  ] as const)("%s", (_name, head, running, admission, expected) => {
    expect(headMayStart(head, running, admission)).toBe(expected);
  });

  it("caps a profile to the machine's budget so it can still run alone", () => {
    expect(profileLimits("large", { memoryBudgetBytes: 8 * GiB, cpuBudgetPercent: 200 })).toEqual({
      memoryBytes: 8 * GiB,
      cpuPercent: 200,
    });
    expect(profileLimits("small", { memoryBudgetBytes: null, cpuBudgetPercent: null })).toEqual({
      memoryBytes: null,
      cpuPercent: 100,
    });
  });

  it("allows up to 1 GiB of swap alongside a job's RAM and CPU limits", () => {
    expect(
      scopeProperties({ memoryBytes: 6 * GiB, cpuPercent: 200, supportsOomPolicy: true }),
    ).toEqual([
      "--property=TimeoutStopSec=5s",
      `--property=MemoryMax=${6 * GiB}`,
      `--property=MemorySwapMax=${GiB}`,
      "--property=CPUQuota=200%",
      "--property=OOMPolicy=kill",
    ]);
  });

  it("keeps swap within half the effective RAM limit on a smaller machine", () => {
    expect(
      scopeProperties({ memoryBytes: GiB, cpuPercent: null, supportsOomPolicy: false }),
    ).toEqual([
      "--property=TimeoutStopSec=5s",
      `--property=MemoryMax=${GiB}`,
      `--property=MemorySwapMax=${GiB / 2}`,
    ]);
  });

  it("leaves swap alone when there is no RAM limit", () => {
    expect(
      scopeProperties({ memoryBytes: null, cpuPercent: 100, supportsOomPolicy: false }),
    ).toEqual(["--property=TimeoutStopSec=5s", "--property=CPUQuota=100%"]);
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
    memoryLimitBytes: 6 * GiB,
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

  it("asks for a larger profile after an OOM kill, and less work once at the largest", () => {
    const log = new JobLog(1024);
    expect(jobReport(failed({ endReason: "oom", exitCode: null }), log)).toContain(
      'Retry with `profile: "large"`',
    );
    expect(jobReport(failed({ endReason: "oom", profile: "large" }), log)).toContain(
      "run less at once",
    );
  });
});
