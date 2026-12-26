import {
  DOCTOR_FRESH_MS,
  DoctorId,
  DoctorStatus,
  HOST_INCIDENT_LIMIT,
  type HostCheckResult,
  type HostDoctorResult,
  type HostIncident,
} from "@t3tools/contracts/hostHealth";
import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../processRunner.ts";
import * as HostHealthStore from "./HostHealthStore.ts";

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const version = Schema.decodeUnknownOption(Schema.Struct({ schemaVersion: NonNegativeInt }));
const decodeV1 = Schema.decodeUnknownOption(
  Schema.Struct({
    checkedAt: Schema.String,
    status: DoctorStatus,
    checks: Schema.Array(
      Schema.Struct({
        id: DoctorId,
        status: DoctorStatus,
        message: Schema.String,
        metrics: Schema.optionalKey(Schema.Record(Schema.String, NonNegativeInt)),
      }),
    ).check(Schema.isMinLength(1)),
  }),
);

const storage = ["availableBytes", "totalBytes"] as const;
const systemd = ["failed", "failedOther", "failedScopes", "unreadable"] as const;
const metricsById = {
  "host.resources": ["cpu", "ramBytes"],
  "storage.root": storage,
  "storage.home": storage,
  "systemd.system": systemd,
  "systemd.user": systemd,
  "memory.oom": ["systemKills", "cgroupKills"],
  "display.tailremote": ["upstream", "x11"],
  "display.x11": ["followerActive", "routeVerified"],
  "display.compositor": ["temporaryDesktopInstalled", "temporaryMode"],
  "display.gpu": ["gpu"],
  "display.wayland": ["waylandSocket"],
} as const;

const invalid = { state: "invalid" } as const;
export function parseDoctor(stdout: string, code: number | null, now: number): HostDoctorResult {
  const json = Option.getOrUndefined(decodeJson(stdout));
  const header = Option.getOrUndefined(version(json));
  if (!header) return invalid;
  if (header.schemaVersion !== 1) return { state: "unknown-version" };
  const report = Option.getOrUndefined(decodeV1(json));
  if (!report || code !== (report.status === "fail" ? 1 : 0)) return invalid;
  const stamp = Option.getOrUndefined(DateTime.make(report.checkedAt));
  if (
    !stamp ||
    DateTime.formatIso(stamp) !== report.checkedAt.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z")
  )
    return invalid;
  const checkedAt = DateTime.toEpochMillis(stamp);
  if (checkedAt < 0 || checkedAt > now) return invalid;
  const ids = new Set<string>();
  const checks = [];
  let worst: typeof DoctorStatus.Type = "ok";
  for (const check of report.checks) {
    if (ids.has(check.id)) return invalid;
    ids.add(check.id);
    if (check.status === "fail" || worst === "ok") worst = check.status;
    const allowed = Object.hasOwn(metricsById, check.id)
      ? metricsById[check.id as keyof typeof metricsById]
      : [];
    const metrics = [];
    for (const name of allowed) {
      const value = check.metrics?.[name];
      if (value === undefined) continue;
      if (!Number.isSafeInteger(value) || (check.id.startsWith("display.") && value > 1))
        return invalid;
      metrics.push({ name, value });
    }
    const { availableBytes, totalBytes } = check.metrics ?? {};
    if (availableBytes !== undefined && totalBytes !== undefined && availableBytes > totalBytes)
      return invalid;
    checks.push({ id: check.id, status: check.status, metrics });
  }
  if (worst !== report.status) return invalid;
  return {
    state: now - checkedAt > DOCTOR_FRESH_MS ? "stale" : "ready",
    checkedAt,
    status: report.status,
    checks,
  };
}

// SD_MESSAGE_UNIT_RESTART_SCHEDULED records a restart request, not a successful start.
const restartId = "5eb03494b6584870a536b337290809b3";
const decodeEntry = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      __REALTIME_TIMESTAMP: Schema.String,
      _TRANSPORT: Schema.String,
      MESSAGE: Schema.String,
      _COMM: Schema.optionalKey(Schema.String),
      MESSAGE_ID: Schema.optionalKey(Schema.String),
      USER_UNIT: Schema.optionalKey(Schema.String),
      UNIT: Schema.optionalKey(Schema.String),
    }),
  ),
);

export function journalIncidents(stdout: string, now: number) {
  const entries = [];
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    const row = Option.getOrUndefined(decodeEntry(line));
    if (!row || !/^\d+$/.test(row.__REALTIME_TIMESTAMP)) continue;
    const micros = Number(row.__REALTIME_TIMESTAMP);
    const at = Math.floor(micros / 1000);
    if (!Number.isSafeInteger(micros) || at > now || at < now - 30 * 86400000) continue;
    let kind: HostIncident["kind"];
    if (
      row._TRANSPORT === "kernel" &&
      /^Memory cgroup out of memory: Killed process \d+\b/i.test(row.MESSAGE)
    )
      kind = "cgroup-oom";
    else if (
      row._TRANSPORT === "kernel" &&
      /^Out of memory: Killed process \d+\b/i.test(row.MESSAGE)
    )
      kind = "system-oom";
    else if (
      row.MESSAGE_ID === restartId &&
      row._COMM === "systemd" &&
      (row.USER_UNIT ?? row.UNIT)?.endsWith(".service")
    )
      kind = "restart";
    else continue;
    entries.push({ key: kind + "-" + micros, incident: { kind, at } });
  }
  return entries;
}

export const make = Effect.fn("HostCheck.make")(function* () {
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const store = yield* HostHealthStore.HostHealthStore;
  const lock = yield* Semaphore.make(1);
  const doctor = Effect.fn("HostCheck.doctor")(function* (): Effect.fn.Return<HostDoctorResult> {
    const root = env.IGLO_CODE_DOCTOR_ROOT;
    const bun = env.IGLO_CODE_DOCTOR_BUN;
    if (!root && !bun) return { state: "unsupported" };
    if (!root || !bun || !path.isAbsolute(root) || !path.isAbsolute(bun))
      return { state: "inaccessible" };
    const run = yield* runner
      .run({
        command: bun,
        cwd: root,
        args: ["src/cli.ts", "doctor", "--json"],
        timeout: "60 seconds",
        timeoutBehavior: "timedOutResult",
        maxOutputBytes: 64 * 1024,
        outputMode: "truncate",
      })
      .pipe(Effect.option);
    if (Option.isNone(run)) return { state: "inaccessible" };
    const output = run.value;
    if (output.timedOut) return { state: "timeout" };
    if (output.code === null || output.code > 1 || !output.stdout.trim())
      return { state: "inaccessible" };
    if (output.stdoutTruncated || output.stdoutInvalidUtf8) return invalid;
    return parseDoctor(output.stdout, output.code, yield* Clock.currentTimeMillis);
  });
  const journal = Effect.fn("HostCheck.journal")(function* (): Effect.fn.Return<
    HostCheckResult["journal"]
  > {
    if (platform !== "linux") return "unsupported";
    const run = yield* runner
      .run({
        command: "/usr/bin/journalctl",
        args: [
          "--no-pager",
          "--since=30 days ago",
          "--lines=" + HOST_INCIDENT_LIMIT,
          "--output=json",
          "--output-fields=_TRANSPORT,MESSAGE,_COMM,MESSAGE_ID,UNIT,USER_UNIT",
          "--grep=^(Memory cgroup )?[Oo]ut of memory: [Kk]illed process |Scheduled restart job",
          "_TRANSPORT=kernel",
          "+",
          "MESSAGE_ID=" + restartId,
        ],
        timeout: "5 seconds",
        timeoutBehavior: "timedOutResult",
        maxOutputBytes: 256 * 1024,
      })
      .pipe(Effect.option);
    if (Option.isNone(run)) return "unavailable";
    if (run.value.timedOut) return "timeout";
    const output = run.value;
    if (
      output.stderr.trim() ||
      output.stderrInvalidUtf8 ||
      output.stdoutInvalidUtf8 ||
      output.stdoutTruncated ||
      output.stderrTruncated
    )
      return "unavailable";
    // journalctl --grep exits 1 with empty streams when nothing matched.
    if (output.code === 1 && output.stdout === "") return "read";
    if (output.code !== 0) return "unavailable";
    const entries = journalIncidents(output.stdout, yield* Clock.currentTimeMillis);
    return yield* store.recordIncidents(entries).pipe(
      Effect.as("read" as const),
      Effect.orElseSucceed(() => "unavailable" as const),
    );
  });
  return lock
    .withPermitsIfAvailable(1)(
      Effect.all({ doctor: doctor(), journal: journal() }, { concurrency: 2 }),
    )
    .pipe(
      Effect.map(
        Option.getOrElse((): HostCheckResult => ({
          doctor: { state: "inaccessible" },
          journal: "unavailable",
        })),
      ),
    );
});
