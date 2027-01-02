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
import { parseLinuxMeminfo } from "../hostHealth/HostMetricsParsers.ts";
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
 * whose cgroup measures its memory and gives it a proportional CPU weight (allowing bursts onto idle
 * cores). No job has a memory limit: past their shared budget all jobs slow down on swap. Elsewhere
 * jobs run as plain process groups under advisory queue scheduling.
 */
export class LocalJobSandbox extends Context.Service<
  LocalJobSandbox,
  {
    readonly enforcement: LocalJobEnforcement;
    readonly wrap: (input: {
      readonly jobId: string;
      readonly command: string;
      readonly cpuPercent: number | null;
    }) => SandboxedCommand;
    /**
     * Applies or clears an aggregate host CPU cap on all jobs together, and the RAM past which they
     * are pushed to swap so the server and agents stay responsive.
     */
    readonly configureSlice: (input: {
      readonly cpuQuotaPercent: number | null;
      readonly memoryHighBytes: number;
    }) => Effect.Effect<void>;
    /** Memory and swap each running unit holds, without page cache; empty without cgroups. */
    readonly measureMemory: (
      units: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyMap<string, number>>;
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

/** Maps a requested CPU percent (100 = 1 core) to a cgroup v2 CPUWeight (10–10000). */
function cpuPercentToWeight(cpuPercent: number | null): number | null {
  return cpuPercent === null ? null : Math.max(10, Math.min(10000, Math.round(cpuPercent)));
}

export function scopeProperties(input: {
  readonly cpuPercent: number | null;
  readonly supportsOomPolicy: boolean;
  readonly supportsCpuWeight?: boolean | undefined;
}): ReadonlyArray<string> {
  // When CPUWeight is unavailable (e.g. cpu controller not delegated), leave CPU uncapped rather
  // than falling back to hard per-job CPUQuota throttling.
  const cpuWeight = input.supportsCpuWeight === false ? null : cpuPercentToWeight(input.cpuPercent);
  return [
    "--property=TimeoutStopSec=5s",
    ...(cpuWeight === null ? [] : [`--property=CPUWeight=${cpuWeight}`]),
    ...(input.supportsOomPolicy ? ["--property=OOMPolicy=kill"] : []),
  ];
}

/**
 * What a cgroup holds in RAM and swap, less the page cache and slab the kernel can just drop.
 * Swap already counts pages that are in zswap or were just read back, so their copy in RAM is left out.
 */
export function usedCgroupMemory(current: string, swap: string, stat: string): number {
  const values = parseKeyValues(stat.replaceAll(" ", "="));
  const reclaimable = [
    "inactive_file",
    "active_file",
    "slab_reclaimable",
    "zswap",
    "swapcached",
  ].reduce((sum, key) => sum + Number(values.get(key) ?? 0), 0);
  return Math.max(0, Number(current.trim()) - reclaimable) + Number(swap.trim());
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
// Prints a memory setting of the cgroup the probe runs in, so the probe proves memory control.
const PROBE_SCRIPT = 'cat "/sys/fs/cgroup$(sed -n "s/^0:://p" /proc/self/cgroup)/memory.high"';
// Above the agents' 300: when memory and swap are gone, a job goes before an agent or the server.
const JOB_SCRIPT = '{ echo 500 >/proc/self/oom_score_adj; } 2>/dev/null; exec /bin/sh -c "$1"';
// With less swap left, holding jobs back would only stall them. Letting go leaves a runaway to the
// OOM killers, which wait for both RAM and swap to run out.
const MIN_FREE_SWAP_RATIO = 0.1;
const OUTCOME_POLL_ATTEMPTS = 20;

const countOnly = LocalJobSandbox.of({
  enforcement: "count",
  wrap: ({ command }) => ({ command: SHELL, args: ["-c", command] }),
  configureSlice: Effect.fn("LocalJobSandbox.configureSlice")(() => Effect.void),
  measureMemory: Effect.fn("LocalJobSandbox.measureMemory")(() => Effect.succeed(new Map())),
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
  const memoryProperty = `--property=MemoryHigh=${PROBE_MEMORY_BYTES}`;
  let supportsOomPolicy = false;
  let supportsCpuWeight = false;
  if (yield* probe([memoryProperty, "--property=OOMPolicy=kill", "--property=CPUWeight=100"])) {
    supportsOomPolicy = true;
    supportsCpuWeight = true;
  } else {
    // Scopes take OOMPolicy from systemd 253; older managers or partial delegations still control RAM.
    supportsOomPolicy = yield* probe([memoryProperty, "--property=OOMPolicy=kill"]);
    if (!supportsOomPolicy && !(yield* probe([memoryProperty]))) {
      yield* Effect.logInfo(
        "Local jobs run without cgroups: no systemd user manager with memory control",
      );
      return countOnly;
    }
    supportsCpuWeight = yield* probe([memoryProperty, "--property=CPUWeight=100"]);
  }
  yield* Effect.logInfo("Local jobs run in systemd scopes", {
    slice,
    oomPolicy: supportsOomPolicy,
    cpuWeight: supportsCpuWeight,
  });

  const swapAbsorbsJobs = fileSystem.readFileString("/proc/meminfo").pipe(
    Effect.map((text) => {
      const host = parseLinuxMeminfo(text);
      if (host === null) return false;
      return host.swapTotalBytes - host.swapUsedBytes > host.swapTotalBytes * MIN_FREE_SWAP_RATIO;
    }),
    Effect.orElseSucceed(() => false),
  );

  let appliedSlice: string | undefined;
  const configureSlice = Effect.fn("LocalJobSandbox.configureSlice")(function* (input: {
    readonly cpuQuotaPercent: number | null;
    readonly memoryHighBytes: number;
  }) {
    const properties = [
      input.cpuQuotaPercent === null ? "CPUQuota=" : `CPUQuota=${input.cpuQuotaPercent}%`,
      `MemoryHigh=${(yield* swapAbsorbsJobs) ? input.memoryHighBytes : "infinity"}`,
    ];
    if (properties.join() === appliedSlice) return;
    const result = yield* run(systemctl, [
      "--user",
      "set-property",
      "--runtime",
      slice,
      ...properties,
    ]);
    if (result._tag === "Some" && result.value.code === 0) {
      appliedSlice = properties.join();
      return;
    }
    yield* Effect.logWarning("Failed to update the local job slice; will retry", {
      slice,
      properties,
      code: result._tag === "Some" ? result.value.code : null,
    });
  });

  let sliceCgroup: string | undefined;
  const resolveSliceCgroup = Effect.suspend(() =>
    sliceCgroup !== undefined
      ? Effect.succeed(sliceCgroup)
      : run(systemctl, ["--user", "show", slice, "--property=ControlGroup"]).pipe(
          Effect.map((result) => {
            const found =
              result._tag === "Some"
                ? parseKeyValues(result.value.stdout).get("ControlGroup")
                : undefined;
            if (found) sliceCgroup = found;
            return sliceCgroup;
          }),
        ),
  );

  const measureMemory = Effect.fn("LocalJobSandbox.measureMemory")(function* (
    units: ReadonlyArray<string>,
  ) {
    const usedBytes = new Map<string, number>();
    const cgroup = units.length === 0 ? undefined : yield* resolveSliceCgroup;
    if (cgroup !== undefined) {
      yield* Effect.forEach(
        units,
        (unit) => {
          const directory = `/sys/fs/cgroup${cgroup}/${unit}`;
          return Effect.all([
            fileSystem.readFileString(`${directory}/memory.current`),
            // Absent on kernels without swap accounting.
            fileSystem
              .readFileString(`${directory}/memory.swap.current`)
              .pipe(Effect.orElseSucceed(() => "0")),
            fileSystem.readFileString(`${directory}/memory.stat`),
          ]).pipe(
            Effect.map(([current, swap, stat]) =>
              usedBytes.set(unit, usedCgroupMemory(current, swap, stat)),
            ),
            // A scope that has not started or has just ended has no cgroup.
            Effect.ignore,
          );
        },
        { discard: true },
      );
    }
    return usedBytes;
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
    wrap: ({ jobId, command, cpuPercent }) => {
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
            cpuPercent,
            supportsOomPolicy,
            supportsCpuWeight,
          }),
          "--",
          SHELL,
          "-c",
          JOB_SCRIPT,
          SHELL,
          command,
        ],
        env: { XDG_RUNTIME_DIR: runtimeDir },
        unit,
      };
    },
    configureSlice,
    measureMemory,
    oomKilled,
    stop,
  });
});

export const layer = Layer.effect(LocalJobSandbox, make).pipe(Layer.provide(ProcessRunner.layer));
