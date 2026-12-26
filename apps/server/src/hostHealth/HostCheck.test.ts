import * as NodePath from "@effect/platform-node/NodePath";
import { expect, it } from "@effect/vitest";
import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { HOST_INCIDENT_LIMIT, DOCTOR_FRESH_MS } from "@t3tools/contracts/hostHealth";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  makeRun,
  makeTurnItem,
  runEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as HostCheck from "./HostCheck.ts";
import * as HostHealthStore from "./HostHealthStore.ts";
import * as HostIncidents from "./HostIncidents.ts";
import { runIncident, visibleHistory } from "./HostIncidents.ts";

const checkedAt = "2026-12-01T10:00:00.000Z";
const now = Date.parse(checkedAt);
const check = {
  id: "memory.oom",
  status: "warn",
  message: "private",
  metrics: { systemKills: 0, cgroupKills: 1, private: 123 },
};
const report = {
  schemaVersion: 1,
  checkedAt,
  status: "warn",
  checks: [
    check,
    { id: "systemd.system", status: "ok", message: "private", metrics: { failed: 0 } },
  ],
};
const line = (message: string, at: number) =>
  JSON.stringify({
    __REALTIME_TIMESTAMP: String(at * 1000),
    _TRANSPORT: "kernel",
    MESSAGE: message,
  });
const cgroup = line(
  "Memory cgroup out of memory: Killed process 123 (fixture-limited-test) private",
  now - 1000,
);

it.effect(
  "only imports the requested observations, once, without turning a limited job into a host failure",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      let journal = { stdout: cgroup, stderr: "", code: ChildProcessSpawner.ExitCode(0) };
      const calls: ProcessRunner.ProcessRunInput[] = [];
      const runner = ProcessRunner.ProcessRunner.of({
        run: (input) =>
          Effect.gen(function* () {
            yield* Effect.yieldNow;
            calls.push(input);
            return {
              ...(input.command === "/tools/bun"
                ? {
                    stdout: JSON.stringify(report),
                    stderr: "",
                    code: ChildProcessSpawner.ExitCode(0),
                  }
                : journal),
              timedOut: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
              stdoutTruncated: false,
              stderrTruncated: false,
            };
          }),
      });
      const read = yield* HostCheck.make().pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, {
          IGLO_CODE_DOCTOR_ROOT: "/check",
          IGLO_CODE_DOCTOR_BUN: "/tools/bun",
        }),
      );
      const store = yield* HostHealthStore.HostHealthStore;
      expect(yield* store.readIncidents("1h", now)).toEqual([]);
      expect(calls).toHaveLength(0);
      const [result, overlap] = yield* Effect.all([read, read], { concurrency: 2 });
      expect(overlap).toEqual(result);
      expect(result).toMatchObject({
        doctor: {
          state: "ready",
          status: "warn",
          checks: [
            {
              id: "memory.oom",
              metrics: [
                { name: "systemKills", value: 0 },
                { name: "cgroupKills", value: 1 },
              ],
            },
            { id: "systemd.system", status: "ok", metrics: [{ name: "failed", value: 0 }] },
          ],
        },
        journal: "read",
      });
      expect(JSON.stringify(result)).not.toContain("private");
      expect(calls).toHaveLength(2);
      expect(calls).toContainEqual(
        expect.objectContaining({
          command: "/tools/bun",
          cwd: "/check",
          args: ["src/cli.ts", "doctor", "--json"],
        }),
      );
      yield* read;
      expect(yield* store.readIncidents("1h", now)).toEqual([
        { at: now - 1000, kind: "cgroup-oom" },
      ]);
      journal = { stdout: "", stderr: "", code: ChildProcessSpawner.ExitCode(1) };
      expect((yield* read).journal).toBe("read");
      journal = { ...journal, stderr: "Permission denied" };
      expect((yield* read).journal).toBe("unavailable");
    }).pipe(Effect.provide(Layer.merge(HostHealthStore.layerMemory, NodePath.layerPosix))),
);

it.effect("does not execute an unconfigured or relative doctor and never retries a timeout", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ command }) =>
        Effect.sync(() => {
          calls.push(command);
          return {
            stdout: "private",
            stderr: "private",
            code: null,
            timedOut: true,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        }),
    });
    const run = (env: NodeJS.ProcessEnv) =>
      HostCheck.make().pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, env),
        Effect.flatten,
      );
    expect((yield* run({})).doctor).toEqual({ state: "unsupported" });
    expect(
      (yield* run({ IGLO_CODE_DOCTOR_ROOT: "/trusted", IGLO_CODE_DOCTOR_BUN: "./bun" })).doctor,
    ).toEqual({ state: "inaccessible" });
    expect(calls).toEqual([]);
    expect(
      (yield* run({ IGLO_CODE_DOCTOR_ROOT: "/trusted", IGLO_CODE_DOCTOR_BUN: "/tools/bun" }))
        .doctor,
    ).toEqual({ state: "timeout" });
    expect(calls).toEqual(["/tools/bun"]);
  }).pipe(Effect.provide(Layer.merge(HostHealthStore.layerMemory, NodePath.layerPosix))),
);

it.effect(
  "observes agent limits without treating the starting counters or a job kill as system OOM",
  () =>
    Effect.gen(function* () {
      const store = yield* HostHealthStore.HostHealthStore;
      const recorded = yield* Deferred.make<void>();
      let hits = 9;
      const fs = FileSystem.makeNoop({
        readFileString: (file) =>
          Effect.sync(() => {
            if (file.endsWith("/agents.slice/memory.max")) return "4096\n";
            if (file.endsWith("/app.slice/pids.max")) return "200\n";
            return file.endsWith("memory.events.local") ? "max " + hits + "\noom_kill 4" : "max 1";
          }),
      });
      const context = yield* HostIncidents.layer.pipe(
        Layer.provide(
          Layer.succeed(HostHealthStore.HostHealthStore, {
            ...store,
            recordIncidents: (entries) =>
              store
                .recordIncidents(entries)
                .pipe(Effect.tap(() => Deferred.succeed(recorded, undefined))),
          }),
        ),
        Layer.build,
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          controlGroups: Effect.succeed({ slice: "/app.slice/agents.slice", scopes: [] }),
        }),
      );
      const sample = HostIncidents.HostIncidents.use((s) => s.sample).pipe(Effect.provide(context));
      yield* sample;
      expect(yield* Deferred.isDone(recorded)).toBe(false);
      expect(
        yield* HostIncidents.HostIncidents.use((s) => s.limits).pipe(Effect.provide(context)),
      ).toEqual({ memoryMaxBytes: 4096, tasksMax: 200 });
      hits++;
      yield* TestClock.adjust("10 seconds");
      yield* sample;
      yield* Deferred.await(recorded);
      expect(yield* store.readIncidents("1h", 10000)).toEqual([
        { at: 10000, kind: "memory-limit", limit: 4096 },
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(HostHealthStore.layerMemory, NodePath.layerPosix)),
    ),
);

it("separates system and cgroup kills, ignoring unrelated log text and time coincidences", () => {
  const restart = JSON.stringify({
    __REALTIME_TIMESTAMP: String(now * 1000),
    _TRANSPORT: "journal",
    _COMM: "systemd",
    USER_UNIT: "private.service",
    MESSAGE_ID: "5eb03494b6584870a536b337290809b3",
    MESSAGE: "private",
  });
  const entries = HostCheck.journalIncidents(
    [
      cgroup,
      line("Out of memory: Killed process 14 (private)", now),
      line("example Out of memory: Killed process 4", now),
      cgroup.replace("kernel", "stdout"),
      restart,
    ].join("\n"),
    now,
  );
  expect(entries.map((entry) => entry.incident)).toEqual([
    { kind: "cgroup-oom", at: now - 1000 },
    { kind: "system-oom", at: now },
    { kind: "restart", at: now },
  ]);
  expect(JSON.stringify(entries)).not.toContain("private");
});

it("validates the v1 envelope, observation, metrics and failure exit code", () => {
  const parse = (changes: object, code = 0) =>
    HostCheck.parseDoctor(JSON.stringify({ ...report, ...changes }), code, now);
  expect(parse({ schemaVersion: 2 })).toEqual({ state: "unknown-version" });
  expect(parse({ checkedAt: "2026-02-31T00:00:00Z" }).state).toBe("invalid");
  expect(parse({ checkedAt: "2026-12-01T11:00:00Z" }).state).toBe("invalid");
  expect(HostCheck.parseDoctor(JSON.stringify(report), 0, now + DOCTOR_FRESH_MS + 1).state).toBe(
    "stale",
  );
  expect(parse({ checks: [check, check] }).state).toBe("invalid");
  expect(parse({ status: "ok" }).state).toBe("invalid");
  for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "private", null]) {
    expect(parse({ checks: [{ ...check, metrics: { systemKills: value } }] }).state).toBe(
      "invalid",
    );
  }
  const failed = {
    status: "fail",
    checks: [{ id: "service.iglo-code", message: "private", status: "fail" }],
  };
  expect(parse(failed, 1)).toMatchObject({ state: "ready", status: "fail" });
  expect(parse(failed).state).toBe("invalid");
});

it.effect(
  "preserves only matching run evidence and strips thread references without read access",
  () =>
    Effect.gen(function* () {
      const stamp = DateTime.makeUnsafe(checkedAt);
      const threadId = ThreadId.make("thread:fixture"),
        runId = RunId.make("run:fixture");
      const interrupted = runEvent(
        "event:1",
        "run.updated",
        makeRun(threadId, runId, stamp, { status: "interrupted", completedAt: stamp }),
      );
      const failure = turnItemUpdatedEvent(
        "event:2",
        makeTurnItem(threadId, TurnItemId.make("item:1"), stamp, {
          type: "error",
          status: "failed",
          runId,
          failure: {
            class: "provider_error",
            message: "private",
            code: "oom_kill",
            retryable: false,
          },
        }),
      );
      const stored = { sequence: 1, commandId: null };
      expect(
        runIncident({ ...stored, event: { ...failure, runId: RunId.make("other") } }),
      ).toBeUndefined();
      expect(
        runIncident({ ...stored, event: { ...interrupted, threadId: ThreadId.make("other") } }),
      ).toBeUndefined();
      const store = yield* HostHealthStore.HostHealthStore;
      const entries = [interrupted, failure].map((event) => runIncident({ ...stored, event })!);
      yield* store.recordIncidents(entries);
      yield* store.recordIncidents(entries);
      const incidents = yield* store.readIncidents("1h", now);
      const history = { range: "1h", resolutionSeconds: 10, points: [], incidents } as const;
      expect(visibleHistory(history, true).incidents).toEqual([
        { kind: "agent-oom", at: now, threadId },
        { kind: "interrupted", at: now, threadId },
      ]);
      expect(visibleHistory(history, false).incidents).toEqual([
        { kind: "agent-oom", at: now },
        { kind: "interrupted", at: now },
      ]);
      yield* store.recordIncidents(
        Array.from({ length: HOST_INCIDENT_LIMIT + 1 }, (_, i) => ({
          key: String(i),
          incident: { kind: "system-oom" as const, at: now + i + 1 },
        })),
      );
      const latest = yield* store.readIncidents("1h", now + 60000);
      expect(latest).toHaveLength(HOST_INCIDENT_LIMIT);
      expect(latest.at(-1)?.at).toBe(now + 2);
      expect(yield* store.readIncidents("1h", now + 7200000)).toEqual([]);
    }).pipe(Effect.provide(HostHealthStore.layerMemory)),
);
