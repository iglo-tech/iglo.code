// oxlint-disable effecttsgo/node-builtin-import -- the slice name hashes the state directory.
import * as NodeCrypto from "node:crypto";

import type { LocalJobEnforcement } from "@t3tools/contracts/localJobs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";

export interface SandboxedCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: Record<string, string> | undefined;
  /** The systemd scope holding the job; set with `cgroup` enforcement. */
  readonly unit?: string | undefined;
}

/**
 * Where a job's processes run. On Linux with a systemd user manager each job gets its own scope
 * whose cgroup enforces its memory limit and proportional CPU weight (allowing bursts onto idle
 * cores); elsewhere jobs run as plain process groups under advisory queue scheduling.
 */
export class LocalJobSandbox extends Context.Service<
  LocalJobSandbox,
  {
    readonly enforcement: LocalJobEnforcement;
    readonly wrap: (input: {
      readonly jobId: string;
      readonly command: string;
      readonly memoryBytes: number | null;
      readonly cpuPercent: number | null;
    }) => SandboxedCommand;
    /** Applies or clears an aggregate host CPU cap on the job slice when explicitly configured. */
    readonly configureSlice: (input: {
      readonly cpuQuotaPercent: number | null;
    }) => Effect.Effect<void>;
    /**
     * Whether the kernel killed a process in the job's scope for memory. Ask before `stop`, while
     * the scope still exists. `sigkill` says the job itself ended by SIGKILL (or a shell's 137).
     */
    readonly oomKilled: (unit: string, sigkill: boolean) => Effect.Effect<boolean>;
    /**
     * Stops every process left in the job's scope, including ones that left its process group,
     * and forgets the unit.
     */
    readonly stop: (unit: string) => Effect.Effect<void>;
  }
>()("t3/localJobs/LocalJobSandbox") {}

const SHELL = "/bin/sh";

function ownedJobSlice(stateDir: string): string {
  const hash = NodeCrypto.createHash("sha256").update(stateDir).digest("hex").slice(0, 12);
  return `app-iglocode-jobs-${hash}.slice`;
}

function jobUnit(jobId: string): string {
  return `iglo-code-job-${jobId.replace(/[^a-zA-Z0-9_-]/g, "")}.scope`;
}

// Allow deliberate page-outs while limiting how much swap a runaway job can consume.
function swapLimitBytes(memoryBytes: number): number {
  return Math.min(Math.floor(memoryBytes / 2), 1024 ** 3);
}

/** Maps a requested CPU percent (100 = 1 core) to a cgroup v2 CPUWeight (10–10000). */
function cpuPercentToWeight(cpuPercent: number | null): number | null {
  return cpuPercent === null ? null : Math.max(10, Math.min(10000, Math.round(cpuPercent)));
}

export function scopeProperties(input: {
  readonly memoryBytes: number | null;
  readonly cpuPercent: number | null;
  readonly supportsOomPolicy: boolean;
  readonly supportsCpuWeight?: boolean | undefined;
}): ReadonlyArray<string> {
  // When CPUWeight is unavailable (e.g. cpu controller not delegated), leave CPU uncapped rather
  // than falling back to hard per-job CPUQuota throttling.
  const cpuWeight = input.supportsCpuWeight === false ? null : cpuPercentToWeight(input.cpuPercent);
  return [
    "--property=TimeoutStopSec=5s",
    ...(input.memoryBytes === null
      ? []
      : [
          `--property=MemoryMax=${input.memoryBytes}`,
          `--property=MemorySwapMax=${swapLimitBytes(input.memoryBytes)}`,
        ]),
    ...(cpuWeight === null ? [] : [`--property=CPUWeight=${cpuWeight}`]),
    ...(input.supportsOomPolicy ? ["--property=OOMPolicy=kill"] : []),
  ];
}

function parseKeyValues(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const index = line.indexOf("=");
    if (index > 0) values.set(line.slice(0, index), line.slice(index + 1).trim());
  }
  return values;
}

const PROBE_MEMORY_BYTES = 64 * 1024 * 1024;
// Prints the memory limit of the cgroup the probe runs in, so the probe proves enforcement.
const PROBE_SCRIPT = 'cat "/sys/fs/cgroup$(sed -n "s/^0:://p" /proc/self/cgroup)/memory.max"';
const OUTCOME_POLL_ATTEMPTS = 20;

const countOnly = LocalJobSandbox.of({
  enforcement: "count",
  wrap: ({ command }) => ({ command: SHELL, args: ["-c", command] }),
  configureSlice: Effect.fn("LocalJobSandbox.configureSlice")(() => Effect.void),
  oomKilled: Effect.fn("LocalJobSandbox.oomKilled")((_unit: string, _sigkill: boolean) =>
    Effect.succeed(false),
  ),
  stop: Effect.fn("LocalJobSandbox.stop")(() => Effect.void),
});

/** Advisory scheduling without cgroup limits, as on macOS. */
export const layerCount = Layer.succeed(LocalJobSandbox, countOnly);

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform !== "linux") return countOnly;

  const runner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostEnvironment = yield* HostProcess.Environment;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const slice = ownedJobSlice(stateDir);

  const runtimeDir = hostEnvironment.XDG_RUNTIME_DIR;
  if (runtimeDir === undefined || runtimeDir.length === 0) return countOnly;
  const resolve = (command: string) =>
    resolveCommandPath(command, { env: hostEnvironment }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
    );
  const systemdRun = yield* resolve("systemd-run");
  const systemctl = yield* resolve("systemctl");
  if (systemdRun === null || systemctl === null) return countOnly;

  const run = (command: string, args: ReadonlyArray<string>) =>
    runner.run({ command, args, timeout: "10 seconds" }).pipe(Effect.option);

  // A server killed outright leaves its jobs' scopes running; nothing would ever report them.
  const leftover = yield* run(systemctl, ["--user", "show", slice, "--property=ActiveState"]);
  if (
    leftover._tag === "Some" &&
    parseKeyValues(leftover.value.stdout).get("ActiveState") === "active"
  ) {
    yield* Effect.logWarning("Stopping jobs left by a previous server", { slice });
    yield* run(systemctl, ["--user", "stop", slice]);
  }

  const probe = (properties: ReadonlyArray<string>) =>
    run(systemdRun, [
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      `--slice=${slice}`,
      ...properties,
      "--",
      SHELL,
      "-c",
      PROBE_SCRIPT,
    ]).pipe(
      Effect.map(
        (result) =>
          result._tag === "Some" &&
          result.value.code === 0 &&
          result.value.stdout.trim() === String(PROBE_MEMORY_BYTES),
      ),
    );
  const memoryProperty = `--property=MemoryMax=${PROBE_MEMORY_BYTES}`;
  let supportsOomPolicy = false;
  let supportsCpuWeight = false;
  if (yield* probe([memoryProperty, "--property=OOMPolicy=kill", "--property=CPUWeight=100"])) {
    supportsOomPolicy = true;
    supportsCpuWeight = true;
  } else {
    // Scopes take OOMPolicy from systemd 253; older managers or partial delegations still enforce RAM.
    supportsOomPolicy = yield* probe([memoryProperty, "--property=OOMPolicy=kill"]);
    if (!supportsOomPolicy && !(yield* probe([memoryProperty]))) {
      yield* Effect.logInfo(
        "Local jobs run without cgroups: no systemd user manager with memory control",
      );
      return countOnly;
    }
    supportsCpuWeight = yield* probe([memoryProperty, "--property=CPUWeight=100"]);
  }
  yield* Effect.logInfo("Local jobs run in memory-limited systemd scopes", {
    slice,
    oomPolicy: supportsOomPolicy,
    cpuWeight: supportsCpuWeight,
  });

  let appliedSliceCpuQuota: number | null | undefined = undefined;
  const configureSlice = Effect.fn("LocalJobSandbox.configureSlice")(function* (input: {
    readonly cpuQuotaPercent: number | null;
  }) {
    if (input.cpuQuotaPercent === appliedSliceCpuQuota) return;
    const property =
      input.cpuQuotaPercent === null ? "CPUQuota=" : `CPUQuota=${input.cpuQuotaPercent}%`;
    const result = yield* run(systemctl, ["--user", "set-property", "--runtime", slice, property]);
    if (result._tag === "Some" && result.value.code === 0) {
      appliedSliceCpuQuota = input.cpuQuotaPercent;
      return;
    }
    yield* Effect.logWarning("Failed to update local job slice CPUQuota; will retry", {
      slice,
      property,
      code: result._tag === "Some" ? result.value.code : null,
    });
  });

  const show = (unit: string) =>
    run(systemctl, [
      "--user",
      "show",
      unit,
      "--property=LoadState,ActiveState,Result,ControlGroup",
    ]).pipe(
      Effect.map((result) =>
        result._tag === "Some" && result.value.code === 0
          ? parseKeyValues(result.value.stdout)
          : undefined,
      ),
    );

  // Counts kills of any process in the scope, such as one test worker, not only the shell's.
  const cgroupOomKills = (controlGroup: string | undefined) =>
    controlGroup === undefined || controlGroup.length === 0
      ? Effect.succeed(0)
      : fileSystem.readFileString(`/sys/fs/cgroup${controlGroup}/memory.events`).pipe(
          Effect.map((text) =>
            Number(parseKeyValues(text.replaceAll(" ", "=")).get("oom_kill") ?? 0),
          ),
          Effect.orElseSucceed(() => 0),
        );

  const oomKilled = Effect.fn("LocalJobSandbox.oomKilled")(function* (
    unit: string,
    sigkill: boolean,
  ) {
    for (let attempt = 0; attempt < OUTCOME_POLL_ATTEMPTS; attempt++) {
      const state = yield* show(unit);
      if (state === undefined || state.get("LoadState") !== "loaded") break;
      if ((yield* cgroupOomKills(state.get("ControlGroup"))) > 0) return true;
      const active = state.get("ActiveState");
      if (active === "failed" || active === "inactive") {
        if (state.get("Result") === "oom-kill") return true;
        break;
      }
      // The job's process exits before systemd records why; give it a moment.
      yield* Effect.sleep("100 millis");
    }
    // Without OOMPolicy systemd may not record the kill once the scope is gone.
    return sigkill && !supportsOomPolicy;
  });

  const stop = Effect.fn("LocalJobSandbox.stop")(function* (unit: string) {
    yield* run(systemctl, ["--user", "stop", unit]);
    yield* run(systemctl, ["--user", "reset-failed", unit]);
  });

  return LocalJobSandbox.of({
    enforcement: "cgroup",
    wrap: ({ jobId, command, memoryBytes, cpuPercent }) => {
      const unit = jobUnit(jobId);
      return {
        command: systemdRun,
        args: [
          "--user",
          "--scope",
          "--quiet",
          `--slice=${slice}`,
          `--unit=${unit}`,
          ...scopeProperties({
            memoryBytes,
            cpuPercent,
            supportsOomPolicy,
            supportsCpuWeight,
          }),
          "--",
          SHELL,
          "-c",
          command,
        ],
        env: { XDG_RUNTIME_DIR: runtimeDir },
        unit,
      };
    },
    configureSlice,
    oomKilled,
    stop,
  });
});

export const layer = Layer.effect(LocalJobSandbox, make).pipe(Layer.provide(ProcessRunner.layer));
