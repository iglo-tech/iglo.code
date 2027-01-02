import { expect, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as LocalJobRunner from "./LocalJobRunner.ts";
import { layerJobs as layer, layerJobsAuto, layerJobsWith } from "./LocalJobRunner.testkit.ts";
import * as LocalJobSandbox from "./LocalJobSandbox.ts";

const threadId = ThreadId.make("thread:jobs");

it.live("runs one job at a time, best priority first, and wakes the thread with the outcome", () =>
  Effect.gen(function* () {
    const runner = yield* LocalJobRunner.LocalJobRunner;
    const completion = yield* runner.completions.pipe(Stream.runHead, Effect.forkScoped);
    const blocker = yield* runner.submit({ command: "sleep 30", cwd: "/", timeoutMinutes: 1 });
    expect(blocker.status).toBe("running");

    const scheduled = yield* runner.submit({
      command: "echo later",
      cwd: "/",
      priority: "scheduled",
      timeoutMinutes: 1,
    });
    const origin = RunId.make("origin");
    const failing = yield* runner.submit({
      command: "echo boom; exit 3",
      sourceRunId: origin,
      cwd: "/",
      timeoutMinutes: 1,
      threadId,
    });
    expect(yield* runner.hasWakeForRun(threadId)).toBe(true);
    expect((yield* runner.pendingThreadJobs(threadId)).get(threadId)).toMatchObject([
      {
        id: failing.id,
        command: "echo boom; exit 3",
        status: "queued",
        queuePosition: 1,
        sourceRunId: origin,
      },
    ]);
    const queued = yield* runner.snapshot;
    expect(yield* runner.hasWakeForRun(threadId, origin)).toBe(true);
    expect(yield* runner.hasWakeForRun(threadId, origin, DateTime.makeUnsafe(0))).toBe(false);
    expect(yield* runner.hasWakeForRun(threadId, RunId.make("other"))).toBe(false);
    expect(queued.queued.map((job) => [job.id, job.queuePosition])).toEqual([
      [failing.id, 1],
      [scheduled.id, 2],
    ]);

    // Cancelling the running job frees its slot; the queue moves on in order.
    const cancelled = yield* runner.cancel(blocker.id, "user");
    expect(cancelled.status).toBe("cancelled");

    const woke = Option.getOrThrow(yield* Fiber.join(completion));
    expect(woke.sourceRunId).toBe(origin);
    expect(yield* runner.hasWakeForRun(threadId, origin)).toBe(false);
    const queuedAt = DateTime.makeUnsafe(failing.createdAt);
    const doneAt = DateTime.makeUnsafe(woke.job.endedAt!);
    expect(yield* runner.hasWakeForRun(threadId, origin, queuedAt)).toBe(true);
    expect(yield* runner.hasWakeForRun(threadId, origin, doneAt)).toBe(false);
    expect(woke.job).toMatchObject({
      id: failing.id,
      status: "failed",
      endReason: "exit",
      exitCode: 3,
    });
    expect(woke.report).toContain("failed with exit code 3");
    expect(woke.report).toContain("boom");

    expect(yield* runner.hasWakeForRun(threadId)).toBe(true);
    expect((yield* runner.pendingThreadJobs(threadId)).get(threadId)).toMatchObject([
      { id: failing.id, status: "failed", sourceRunId: origin },
    ]);
    yield* woke.delivered;
    expect(yield* runner.hasWakeForRun(threadId)).toBe(false);
    expect((yield* runner.pendingThreadJobs(threadId)).get(threadId)).toBeUndefined();
    const last = yield* runner.awaitEnd(scheduled.id, "30 seconds");
    expect(Option.getOrThrow(last).status).toBe("succeeded");
    const log = yield* runner.log({ jobId: scheduled.id });
    expect(log.text).toBe("later");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "promotes a waiting job, cancels a thread's jobs quietly, and wakes it for a user cancel",
  () =>
    Effect.gen(function* () {
      const runner = yield* LocalJobRunner.LocalJobRunner;
      const completion = yield* runner.completions.pipe(Stream.runHead, Effect.forkScoped);
      // Nothing below waits on anything, so let the subscriber start before the job ends.
      yield* Effect.yieldNow;
      const blocker = yield* runner.submit({ command: "sleep 30", cwd: "/", timeoutMinutes: 1 });
      const first = yield* runner.submit({ command: "true", cwd: "/", timeoutMinutes: 1 });
      const second = yield* runner.submit({
        command: "true",
        cwd: "/",
        timeoutMinutes: 1,
        threadId,
      });
      const promoted = yield* runner.promote(second.id);
      expect(promoted.queuePosition).toBe(1);
      expect((yield* runner.get(first.id)).queuePosition).toBe(2);

      yield* runner.cancelThread(threadId);
      expect((yield* runner.get(second.id)).status).toBe("cancelled");

      // The thread was told its job would wake it, so a waiting job cancelled by a person does.
      const third = yield* runner.submit({
        command: "true",
        cwd: "/",
        timeoutMinutes: 1,
        threadId,
      });
      yield* runner.cancel(third.id, "user");
      expect(Option.getOrThrow(yield* Fiber.join(completion)).job).toMatchObject({
        id: third.id,
        status: "cancelled",
      });

      yield* runner.cancel(blocker.id, "user");
      expect(Option.getOrThrow(yield* runner.awaitEnd(first.id, "30 seconds")).status).toBe(
        "succeeded",
      );
      const waited = yield* runner.submit({
        command: "true",
        cwd: "/",
        timeoutMinutes: 1,
        threadId,
        sourceRunId: RunId.make("waited"),
        waitFor: "30 seconds",
      });
      expect(waited.status).toBe("succeeded");
      expect(yield* runner.hasWakeForRun(threadId, RunId.make("waited"))).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("stops a thread before its waiting command can take the released slot", () =>
  Effect.gen(function* () {
    const runner = yield* LocalJobRunner.LocalJobRunner;
    const input = { threadId, cwd: "/", timeoutMinutes: 1 };
    const first = yield* runner.submit({ ...input, command: "sleep 30" });
    const second = yield* runner.submit({ ...input, command: "echo should-not-run" });
    yield* runner.cancelThread(threadId);
    expect((yield* runner.get(first.id)).status).toBe("cancelled");
    expect(yield* runner.get(second.id)).toMatchObject({ status: "cancelled", startedAt: null });
  }).pipe(Effect.provide(layer)),
);

it.live(
  "scales default concurrency to host hardware and backfills small jobs past a waiting large job",
  () =>
    Effect.gen(function* () {
      const runner = yield* LocalJobRunner.LocalJobRunner;
      // 32 GiB / 16 CPU mock host -> 24 GiB RAM budget, 16 CPU budget, 16 auto slots.
      const blocker = yield* runner.submit({
        command: "sleep 30",
        cwd: "/",
        memoryGb: 16,
        cpuCores: 8,
        timeoutMinutes: 1,
      });
      expect(blocker.status).toBe("running");

      const largeWaiting = yield* runner.submit({
        command: "sleep 30",
        cwd: "/",
        memoryGb: 16,
        cpuCores: 8,
        timeoutMinutes: 1,
      });
      expect(largeWaiting.status).toBe("queued");

      // A 2 GB / 2 CPU job fits the remaining 8 GiB / 8 CPU and backfills past the waiting large job.
      const backfilled = yield* runner.submit({
        command: "echo fast",
        cwd: "/",
        memoryGb: 2,
        cpuCores: 2,
        timeoutMinutes: 1,
        waitFor: "30 seconds",
      });
      expect(backfilled.status).toBe("succeeded");

      const snap = yield* runner.snapshot;
      expect(snap.maxConcurrentJobs).toBe(16);
      expect(snap.memoryBudgetBytes).toBe(24 * 1024 ** 3);
      expect(snap.cpuBudgetPercent).toBe(1600);

      yield* runner.cancel(largeWaiting.id, "user");
      yield* runner.cancel(blocker.id, "user");
    }).pipe(Effect.scoped, Effect.provide(layerJobsAuto)),
);

it.live("lets a job finish far over its estimate and reports its peak", () => {
  const GiB = 1024 ** 3;
  const sandbox = Layer.effect(
    LocalJobSandbox.LocalJobSandbox,
    Effect.map(LocalJobSandbox.LocalJobSandbox, (count) => ({
      ...count,
      wrap: (input: Parameters<typeof count.wrap>[0]) => ({ ...count.wrap(input), unit: "job" }),
      measureMemory: (units: ReadonlyArray<string>) =>
        Effect.succeed(new Map(units.map((unit) => [unit, 9 * GiB]))),
    })),
  ).pipe(Layer.provide(LocalJobSandbox.layerCount));
  return Effect.gen(function* () {
    const runner = yield* LocalJobRunner.LocalJobRunner;
    const job = yield* runner.submit({
      command: "sleep 6",
      cwd: "/",
      memoryGb: 2,
      timeoutMinutes: 1,
      waitFor: "30 seconds",
    });
    expect(job).toMatchObject({ status: "succeeded", memoryPeakBytes: 9 * GiB });
    expect(yield* runner.report(job.id)).toContain("Peak memory 9 GB, estimated 2 GB.");
  }).pipe(Effect.provide(layerJobsWith(sandbox)));
});
