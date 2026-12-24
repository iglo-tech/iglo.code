import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as ProcessRunner from "./processRunner.ts";
import * as NonBlockingSpawner from "./process/NonBlockingSpawner.ts";

type ChildProcessCommand = {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: {
    readonly shell?: boolean | string;
  };
};

function asChildProcessCommand(command: unknown): ChildProcessCommand {
  return command as ChildProcessCommand;
}

function makeHandle(input: {
  readonly stdout?: string | Stream.Stream<Uint8Array>;
  readonly stderr?: string | Stream.Stream<Uint8Array>;
  readonly code?: number;
  readonly stdin?: ChildProcessSpawner.ChildProcessHandle["stdin"];
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode, PlatformError.PlatformError>;
}) {
  const exitCode = input.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(input.code ?? 0));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: input.stdin ?? Sink.drain,
    stdout:
      typeof input.stdout === "string"
        ? Stream.encodeText(Stream.make(input.stdout))
        : (input.stdout ?? Stream.empty),
    stderr:
      typeof input.stderr === "string"
        ? Stream.encodeText(Stream.make(input.stderr))
        : (input.stderr ?? Stream.empty),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeSpawner(
  f: (
    command: ChildProcessCommand,
  ) => Effect.Effect<ChildProcessSpawner.ChildProcessHandle, PlatformError.PlatformError>,
) {
  return ChildProcessSpawner.make((command) => f(asChildProcessCommand(command)));
}

const runWith =
  (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
  (input: ProcessRunner.ProcessRunInput) =>
    Effect.service(ProcessRunner.ProcessRunner).pipe(
      Effect.flatMap((runner) =>
        runner.run({
          ...input,
        }),
      ),
      Effect.provide(
        ProcessRunner.layer.pipe(
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        ),
      ),
    );

describe("runProcess", () => {
  it.effect("resolves and escapes Windows command shims before spawning", () => {
    const spawner = makeSpawner((command) =>
      Effect.sync(() => {
        expect(command.command).toBe(
          [
            '^"C:\\Users\\tester\\AppData\\Roaming\\npm\\az.cmd^"',
            '^"repos^"',
            '^"pr^"',
            '^"list^"',
            '^"--source-branch^"',
            '^"feature^ ^&^ release^"',
          ].join(" "),
        );
        expect(command.args).toEqual([]);
        expect(command.options.shell).toBe(true);
        return makeHandle({ stdout: "[]" });
      }),
    );

    return runWith(spawner)({
      command: "az",
      args: ["repos", "pr", "list", "--source-branch", "feature & release"],
      env: { AZURE_CONFIG_DIR: "C:\\Users\\tester\\.azure" },
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, {
        PATH: "C:\\Users\\tester\\AppData\\Roaming\\npm",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      }),
      Effect.provideService(SpawnExecutableResolution, (_command, _platform, env) =>
        env.PATH === "C:\\Users\\tester\\AppData\\Roaming\\npm" &&
        env.AZURE_CONFIG_DIR === "C:\\Users\\tester\\.azure"
          ? "C:\\Users\\tester\\AppData\\Roaming\\npm\\az.cmd"
          : undefined,
      ),
      Effect.map((result) => {
        expect(result.stdout).toBe("[]");
      }),
    );
  });

  it.effect("hands a shell-mode command line to cmd.exe unquoted", () => {
    const line = 'node -e "process.exit(0)" && echo "done"';
    const spawner = makeSpawner((command) =>
      Effect.sync(() => {
        expect(command.command).toBe(line);
        expect(command.args).toEqual([]);
        expect(command.options.shell).toBe("C:\\Windows\\System32\\cmd.exe");
        return makeHandle({ stdout: "" });
      }),
    );

    return runWith(spawner)({ command: "cmd.exe", args: [line], shell: true }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, { PATH: "C:\\Windows\\System32" }),
      Effect.provideService(SpawnExecutableResolution, () => "C:\\Windows\\System32\\cmd.exe"),
    );
  });

  it.effect("fails when output exceeds max buffer in default mode", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner(() => Effect.succeed(makeHandle({ stdout: "x".repeat(2048) })));

      const error = yield* runWith(spawner)({
        command: "fake",
        args: ["stdout-bytes", "2048"],
        maxOutputBytes: 128,
      }).pipe(Effect.flip);

      expect(error._tag).toBe("ProcessOutputLimitError");
      if (error._tag !== "ProcessOutputLimitError") {
        return expect.fail("Expected ProcessOutputLimitError");
      }
      expect(error).toMatchObject({
        stream: "stdout",
        maxBytes: 128,
        observedBytes: 2048,
      });
      expect(error.message).toBe(
        "Process 'fake' stdout produced 2048 bytes, exceeding the 128 byte limit",
      );
    }),
  );

  it.effect("truncates output when outputMode is truncate", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner(() => Effect.succeed(makeHandle({ stdout: "x".repeat(2048) })));

      const result = yield* runWith(spawner)({
        command: "fake",
        args: ["stdout-bytes", "2048"],
        maxOutputBytes: 128,
        outputMode: "truncate",
      });

      expect(result.code).toBe(0);
      expect(result.stdout.length).toBeLessThanOrEqual(128);
      expect(result.stdoutTruncated).toBe(true);
      expect(result.stderrTruncated).toBe(false);
    }),
  );

  it.effect("writes stdin before waiting for exit", () =>
    Effect.gen(function* () {
      const stdinWritten = yield* Deferred.make<void>();
      const decoder = new TextDecoder();
      const spawner = makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            stdout: "stdin payload",
            stdin: Sink.forEach((chunk: Uint8Array) => {
              const text = decoder.decode(chunk, { stream: true });
              return text.includes("stdin payload")
                ? Deferred.succeed(stdinWritten, undefined)
                : Effect.void;
            }),
            exitCode: Deferred.await(stdinWritten).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
          }),
        ),
      );

      const result = yield* runWith(spawner)({
        command: "fake",
        args: ["stdin-echo"],
        stdin: "stdin payload",
      });

      expect(result.stdout).toBe("stdin payload");
      expect(result.code).toBe(0);
    }),
  );

  it.effect("still reports ProcessStdinError when stdin write and exitCode both fail", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            stdin: Sink.fail(
              PlatformError.systemError({ _tag: "Unknown", module: "Stream", method: "write" }),
            ),
            exitCode: Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "ChildProcess",
                method: "exitCode",
              }),
            ),
          }),
        ),
      );

      const error = yield* runWith(spawner)({
        command: "fake",
        args: ["stdin-broken"],
        stdin: "payload",
      }).pipe(Effect.flip);

      expect(error._tag).toBe("ProcessStdinError");
    }),
  );

  it.effect("waits for a healthy process-table poll before taking a fresh snapshot", () =>
    Effect.gen(function* () {
      const finish = yield* Deferred.make<void>();
      let spawns = 0;
      const spawner = makeSpawner(() =>
        Effect.sync(() => {
          spawns += 1;
          return spawns === 1
            ? makeHandle({
                stdout: "idle",
                exitCode: Deferred.await(finish).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
              })
            : makeHandle({ stdout: "active" });
        }),
      );
      const run = runWith(spawner);
      const input = { command: "ps", args: [], pollSemaphore: yield* Semaphore.make(1) };
      const poll = yield* run(input).pipe(Effect.forkChild);
      yield* TestClock.adjust(0);
      const check = yield* run({ ...input, timeout: "1 second" }).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust(0);
      expect(check.pollUnsafe()).toBeUndefined();
      expect(spawns).toBe(1);
      yield* Deferred.succeed(finish, undefined);
      expect((yield* Fiber.join(poll)).stdout).toBe("idle");
      expect((yield* Fiber.join(check)).stdout).toBe("active");
    }),
  );

  // macOS `U` and Linux `D` states survive SIGKILL, so the spawner's release never sees an exit.
  it.effect("returns on timeout but does not repeat a poll until the killed child exits", () =>
    Effect.gen(function* () {
      const exited = yield* Deferred.make<void>();
      let spawns = 0;
      const spawner = ChildProcessSpawner.make(() =>
        Effect.suspend(() => {
          spawns += 1;
          if (spawns > 1) return Effect.succeed(makeHandle({}));
          return Effect.acquireRelease(Effect.succeed(makeHandle({ exitCode: Effect.never })), () =>
            Deferred.await(exited),
          );
        }),
      );
      const run = runWith(spawner);
      const poll = {
        command: "lsof",
        args: [],
        timeout: "1 second",
        pollSemaphore: yield* Semaphore.make(1),
      } satisfies ProcessRunner.ProcessRunInput;
      const fiber = yield* run(poll).pipe(Effect.flip, Effect.forkDetach);
      yield* TestClock.adjust("30 seconds");

      const exit = fiber.pollUnsafe();
      expect(exit, "run returned within its timeout").toBeDefined();
      expect(exit && Exit.isSuccess(exit) ? exit.value._tag : exit).toBe("ProcessTimeoutError");
      const retry = yield* run({ ...poll, timeoutBehavior: "timedOutResult" }).pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(retry)).timedOut).toBe(true);
      expect(spawns).toBe(1);
      expect((yield* run({ ...poll, pollSemaphore: yield* Semaphore.make(1) })).timedOut).toBe(
        false,
      );
      yield* Deferred.succeed(exited, undefined);
      yield* TestClock.adjust(0);
      expect((yield* run(poll)).timedOut).toBe(false);
      expect(spawns).toBe(3);
    }),
  );
});

describe("ProcessRunner.layer", () => {
  // The server's spawner stack, as server.ts builds it.
  const layerServer = ProcessRunner.layer.pipe(
    Layer.provide(NonBlockingSpawner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "reports exit code and stderr when a child exits before reading stdin",
    () =>
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        const result = yield* runner.run({
          command: "sh",
          args: ["-c", "echo boom >&2; exit 3"],
          stdin: "x".repeat(256 * 1024),
        });

        expect(result.code).toBe(3);
        expect(result.stderr).toBe("boom\n");
      }).pipe(Effect.provide(layerServer)),
  );
});
