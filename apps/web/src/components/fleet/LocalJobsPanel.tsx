import { linkedThreadRouteParams } from "../../linkedThreadSurface";
import { useAtomValue } from "@effect/atom-react";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  type LocalJob,
  type LocalJobId,
  type LocalJobQueueSnapshot,
  type LocalJobSettings,
} from "@t3tools/contracts/localJobs";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ChevronsUpIcon, ListOrderedIcon, ScrollTextIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { formatBytes } from "../../lib/formatBytes";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { FleetHost } from "./fleetHosts";
import { HealthCard } from "./HealthCard";
import { HEALTH_TONES, usageFillClass } from "./healthTones";
import { formatPercent } from "./hostHealthFormat";
import { useLocalJobLog, useLocalJobs } from "./useHostHealth";

function formatJobDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

const secondsBetween = (from: string, to: number) =>
  Math.max(0, Math.round((to - Date.parse(from)) / 1000));

function formatCpuCores(percent: number): string {
  return String(Math.round((percent / 100) * 10) / 10);
}

/** One line for a host card: how busy its queue is. */
export function LocalJobsLine({ host }: { readonly host: FleetHost }) {
  const gt = useGT();
  const jobs = useLocalJobs(host).data;
  if (jobs === null) return null;
  const memory =
    jobs.memoryBudgetBytes === null
      ? null
      : `${formatBytes(jobs.memoryReservedBytes)} / ${formatBytes(jobs.memoryBudgetBytes)}`;
  return (
    <p className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
      <ListOrderedIcon className="size-3 shrink-0" />
      <span className="truncate">
        {[
          gt`Jobs ${{ running: jobs.running.length }}/${{ max: jobs.maxConcurrentJobs }} running`,
          jobs.queued.length === 0 ? null : gt`${{ count: jobs.queued.length }} waiting`,
          memory,
        ]
          .filter((part) => part !== null)
          .join(" · ")}
      </span>
      {jobs.paused ? (
        <Badge variant="warning" size="sm">
          <T context="job queue drained">Paused</T>
        </Badge>
      ) : jobs.memoryGuard.tripped ? (
        <Badge variant="warning" size="sm">
          <T>Memory guard</T>
        </Badge>
      ) : null}
    </p>
  );
}

/** The host's job queue with its limits, jobs, logs and controls. */
export function LocalJobsCard({ host }: { readonly host: FleetHost }) {
  const gt = useGT();
  const query = useLocalJobs(host);
  const jobs = query.data;
  const [openLog, setOpenLog] = useState<LocalJobId | null>(null);
  if (jobs === null) {
    return query.error === null ? null : (
      <HealthCard.Root className="@container">
        <HealthCard.Header tone={HEALTH_TONES.load} icon={ListOrderedIcon} title={gt`Job queue`} />
        <p className="text-xs text-muted-foreground">{query.error}</p>
      </HealthCard.Root>
    );
  }
  const direct = host.viaEnvironmentId === null;
  return (
    <HealthCard.Root className="@container">
      <HealthCard.Header
        tone={HEALTH_TONES.load}
        icon={ListOrderedIcon}
        title={gt`Job queue`}
        aside={
          <span className="whitespace-normal">
            {" "}
            {jobs.enforcement === "cgroup"
              ? gt`CPU shares enforced by systemd, memory is an estimate`
              : gt`Scheduled by memory and CPU estimates`}
          </span>
        }
      />
      <QueueMeters jobs={jobs} />
      {jobs.memoryGuard.tripped ? (
        <p className="text-xs text-warning-foreground">
          {gt`Holding the queue: memory use ${{ used: formatPercent(jobs.memoryGuard.usedPercent) }} is above the ${{ limit: `${jobs.memoryGuard.limitPercent ?? 0}%` }} guard.`}
        </p>
      ) : null}
      {direct ? <QueueControls host={host} jobs={jobs} /> : null}
      <JobSection
        title={gt`Running`}
        empty={gt`No job is running.`}
        jobs={jobs.running}
        host={host}
        openLog={openLog}
        onToggleLog={setOpenLog}
      />
      <JobSection
        title={gt`Waiting`}
        empty={gt`Nothing is waiting.`}
        jobs={jobs.queued}
        host={host}
        openLog={openLog}
        onToggleLog={setOpenLog}
      />
      {jobs.recent.length === 0 ? null : (
        <JobSection
          title={gt`Recent`}
          empty=""
          jobs={jobs.recent}
          host={host}
          openLog={openLog}
          onToggleLog={setOpenLog}
        />
      )}
    </HealthCard.Root>
  );
}

function QueueMeters({ jobs }: { readonly jobs: LocalJobQueueSnapshot }) {
  const gt = useGT();
  const slots = (jobs.running.length / jobs.maxConcurrentJobs) * 100;
  return (
    <div className="flex flex-col gap-2.5">
      <HealthCard.Meter
        label={gt`Slots`}
        percent={slots}
        value={`${jobs.running.length} / ${jobs.maxConcurrentJobs}`}
        fillClassName={usageFillClass(slots, "bg-violet-500")}
        trackClassName={HEALTH_TONES.load.track}
      />
      {jobs.memoryBudgetBytes === null ? null : (
        <HealthCard.Meter
          label={gt`Memory reserved`}
          percent={(jobs.memoryReservedBytes / Math.max(1, jobs.memoryBudgetBytes)) * 100}
          value={`${formatBytes(jobs.memoryReservedBytes)} / ${formatBytes(jobs.memoryBudgetBytes)}`}
          fillClassName={HEALTH_TONES.memory.swatch}
          trackClassName={HEALTH_TONES.memory.track}
        />
      )}
      {jobs.cpuBudgetPercent === null ? null : (
        <HealthCard.Meter
          label={gt`CPU reserved`}
          percent={(jobs.cpuReservedPercent / Math.max(1, jobs.cpuBudgetPercent)) * 100}
          value={gt`${{ reserved: formatCpuCores(jobs.cpuReservedPercent) }} / ${{ budget: formatCpuCores(jobs.cpuBudgetPercent) }} CPU`}
          fillClassName={HEALTH_TONES.cpu.swatch}
          trackClassName={HEALTH_TONES.cpu.track}
        />
      )}
    </div>
  );
}

function QueueControls({
  host,
  jobs,
}: {
  readonly host: FleetHost;
  readonly jobs: LocalJobQueueSnapshot;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const settings = environments.find(
    (environment) => environment.environmentId === host.environmentId,
  )?.serverConfig?.settings.localJobs;
  const canWrite = useEnvironmentScope(host.environmentId, AuthSettingsWriteScope);
  const update = useAtomCommand(
    serverEnvironment.updateSettings,
    gt`Could not change the job queue`,
  );
  const [editing, setEditing] = useState(false);
  if (settings === undefined) return null;
  const save = (patch: Partial<LocalJobSettings>) =>
    update({ environmentId: host.environmentId, input: { patch: { localJobs: patch } } });
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border/60 p-3">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-xs">
          <Switch
            size="sm"
            checked={jobs.paused}
            disabled={!canWrite}
            onCheckedChange={(paused) => void save({ paused })}
          />
          <T>Pause (running jobs finish, waiting ones stay queued)</T>
        </label>
        <Button
          className="ml-auto"
          size="xs"
          variant="outline"
          disabled={!canWrite}
          onClick={() => setEditing((value) => !value)}
        >
          {editing ? <T>Close limits</T> : <T>Edit limits</T>}
        </Button>
      </div>
      {editing ? (
        <LimitsForm
          settings={settings}
          effectiveMaxConcurrent={jobs.maxConcurrentJobs}
          onSave={async (patch) => {
            const result = await save(patch);
            if (result._tag === "Success") setEditing(false);
          }}
        />
      ) : null}
    </div>
  );
}

const parseOptionalInt = (text: string): number | null | "invalid" => {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const value = Number(trimmed);
  return Number.isInteger(value) ? value : "invalid";
};

function LimitsForm({
  settings,
  effectiveMaxConcurrent,
  onSave,
}: {
  readonly settings: LocalJobSettings;
  readonly effectiveMaxConcurrent: number;
  readonly onSave: (patch: Partial<LocalJobSettings>) => Promise<void>;
}) {
  const gt = useGT();
  const [maxConcurrent, setMaxConcurrent] = useState(
    settings.maxConcurrentJobs === null ? "" : String(settings.maxConcurrentJobs),
  );
  const initialMemoryGb =
    settings.memoryBudgetMb === null ? "" : String(Math.round(settings.memoryBudgetMb / 1024));
  const [memoryGb, setMemoryGb] = useState(initialMemoryGb);
  const [cpuPercent, setCpuPercent] = useState(
    settings.cpuBudgetPercent === null ? "" : String(settings.cpuBudgetPercent),
  );
  const [guard, setGuard] = useState(
    settings.memoryGuardPercent === null ? "" : String(settings.memoryGuardPercent),
  );
  const parsed = {
    maxConcurrentJobs: parseOptionalInt(maxConcurrent),
    memoryGb: parseOptionalInt(memoryGb),
    cpuBudgetPercent: parseOptionalInt(cpuPercent),
    memoryGuardPercent: parseOptionalInt(guard),
  };
  const valid =
    parsed.maxConcurrentJobs !== "invalid" &&
    (parsed.maxConcurrentJobs === null ||
      (parsed.maxConcurrentJobs >= 1 && parsed.maxConcurrentJobs <= 32)) &&
    parsed.memoryGb !== "invalid" &&
    (parsed.memoryGb === null || parsed.memoryGb >= 1) &&
    parsed.cpuBudgetPercent !== "invalid" &&
    (parsed.cpuBudgetPercent === null || parsed.cpuBudgetPercent >= 50) &&
    parsed.memoryGuardPercent !== "invalid" &&
    (parsed.memoryGuardPercent === null ||
      (parsed.memoryGuardPercent >= 50 && parsed.memoryGuardPercent <= 99));
  const field = (label: string, hint: string, value: string, onChange: (next: string) => void) => (
    <label className="flex min-w-0 flex-col gap-1 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <Input
        size="compact"
        inputMode="numeric"
        value={value}
        placeholder={hint}
        onValueChange={(next: string) => onChange(next)}
      />
    </label>
  );
  return (
    <form
      className="grid gap-3 @md:grid-cols-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!valid) return;
        // The budget field shows whole GB; an untouched field keeps the exact saved value.
        const memoryEdited = memoryGb.trim() !== initialMemoryGb;
        void onSave({
          maxConcurrentJobs: parsed.maxConcurrentJobs as number | null,
          memoryGuardPercent: parsed.memoryGuardPercent as number | null,
          ...(memoryEdited
            ? {
                memoryBudgetMb:
                  parsed.memoryGb === null ? null : (parsed.memoryGb as number) * 1024,
              }
            : {}),
          cpuBudgetPercent: parsed.cpuBudgetPercent as number | null,
        });
      }}
    >
      {field(
        gt`Jobs at once`,
        gt`Auto (${{ count: effectiveMaxConcurrent }})`,
        maxConcurrent,
        setMaxConcurrent,
      )}
      {field(gt`Memory guard (%)`, gt`Off`, guard, setGuard)}
      {field(gt`Memory budget (GB)`, gt`75% of RAM`, memoryGb, setMemoryGb)}
      {field(gt`CPU budget (%)`, gt`100% of CPUs`, cpuPercent, setCpuPercent)}
      <div className="flex items-center gap-2 @md:col-span-2">
        <Button size="xs" type="submit" disabled={!valid}>
          <T>Save limits</T>
        </Button>
        {valid ? null : (
          <span className="text-2xs text-destructive-foreground">
            <T>
              Jobs at once: 1–32 or blank for auto. Memory guard: 50–99. CPU budget: at least 50.
            </T>
          </span>
        )}
      </div>
    </form>
  );
}

function JobSection({
  title,
  empty,
  jobs,
  host,
  openLog,
  onToggleLog,
}: {
  readonly title: string;
  readonly empty: string;
  readonly jobs: ReadonlyArray<LocalJob>;
  readonly host: FleetHost;
  readonly openLog: LocalJobId | null;
  readonly onToggleLog: (jobId: LocalJobId | null) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <h3 className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
        {title}
      </h3>
      {jobs.length === 0 ? (
        <p className="text-xs text-muted-foreground">{empty}</p>
      ) : (
        <ul className="flex flex-col divide-y divide-border/60 rounded-lg border border-border/60">
          {jobs.map((job) => (
            <JobRow
              key={job.id}
              job={job}
              host={host}
              logOpen={openLog === job.id}
              onToggleLog={() => onToggleLog(openLog === job.id ? null : job.id)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function JobRow({
  job,
  host,
  logOpen,
  onToggleLog,
}: {
  readonly job: LocalJob;
  readonly host: FleetHost;
  readonly logOpen: boolean;
  readonly onToggleLog: () => void;
}) {
  const gt = useGT();
  const nowMinute = useNowMinute();
  const now = Math.max(Date.parse(`${nowMinute}:00.000Z`), Date.parse(job.createdAt));
  const direct = host.viaEnvironmentId === null;
  const canCancel = useAtomValue(
    serverEnvironment.cancelLocalJob.permissionAtom(host.environmentId),
  );
  const canPromote = useAtomValue(
    serverEnvironment.promoteLocalJob.permissionAtom(host.environmentId),
  );
  const cancel = useAtomCommand(serverEnvironment.cancelLocalJob, gt`Could not cancel the job`);
  const promote = useAtomCommand(serverEnvironment.promoteLocalJob, gt`Could not move the job up`);
  const open = job.status === "queued" || job.status === "running";
  const when =
    job.status === "queued"
      ? gt`#${{ position: job.queuePosition ?? 0 }} · waiting ${{ time: formatJobDuration(secondsBetween(job.createdAt, now)) }}`
      : job.status === "running" && job.startedAt !== null
        ? gt`running ${{ time: formatJobDuration(secondsBetween(job.startedAt, now)) }}`
        : job.startedAt !== null && job.endedAt !== null
          ? formatJobDuration(secondsBetween(job.startedAt, Date.parse(job.endedAt)))
          : "";
  return (
    <li className="flex min-w-0 flex-col gap-2 p-2.5">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <JobStatusBadge job={job} />
        <div className="min-w-0 flex-1 @max-sm:order-last @max-sm:basis-full">
          <Tooltip>
            <TooltipTrigger
              delay={300}
              render={
                <p className="line-clamp-2 wrap-anywhere font-mono text-xs text-foreground">
                  {job.label ?? job.command}
                </p>
              }
            />
            <TooltipPopup>{job.command}</TooltipPopup>
          </Tooltip>
          <p className="wrap-anywhere text-2xs text-muted-foreground">
            {[
              job.memoryLimitBytes === null ? job.profile : `~${formatBytes(job.memoryLimitBytes)}`,
              job.cpuLimitPercent === null
                ? null
                : gt`${{ cores: formatCpuCores(job.cpuLimitPercent) }} CPU`,
              when,
              job.priority === "interactive" ? null : job.priority,
            ]
              .filter((part) => part !== null && part !== "")
              .join(" · ")}
            {job.threadId !== null ? (
              <>
                {" · "}
                <Link
                  {...(host.viaEnvironmentId === null
                    ? {
                        to: "/$environmentId/$threadId" as const,
                        params: { environmentId: host.environmentId, threadId: job.threadId },
                      }
                    : {
                        to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId" as const,
                        params: linkedThreadRouteParams({
                          viaEnvironmentId: host.viaEnvironmentId,
                          environmentId: host.environmentId,
                          threadId: job.threadId,
                        }),
                      })}
                  className="underline-offset-2 hover:underline"
                >
                  <T>thread</T>
                </Link>
              </>
            ) : null}
          </p>
        </div>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Show log`}
          aria-pressed={logOpen}
          onClick={onToggleLog}
        >
          <ScrollTextIcon />
        </Button>
        {direct && job.status === "queued" && canPromote ? (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Move to the front`}
            onClick={() =>
              void promote({ environmentId: host.environmentId, input: { jobId: job.id } })
            }
          >
            <ChevronsUpIcon />
          </Button>
        ) : null}
        {direct && open && canCancel ? (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Cancel job`}
            onClick={() =>
              void cancel({ environmentId: host.environmentId, input: { jobId: job.id } })
            }
          >
            <XIcon />
          </Button>
        ) : null}
      </div>
      {logOpen ? <JobLogView host={host} job={job} /> : null}
    </li>
  );
}

function JobStatusBadge({ job }: { readonly job: LocalJob }) {
  switch (job.status) {
    case "queued":
      return (
        <Badge variant="outline" size="sm">
          <T context="job status">Waiting</T>
        </Badge>
      );
    case "running":
      return (
        <Badge variant="info" size="sm">
          <T context="job status">Running</T>
        </Badge>
      );
    case "succeeded":
      return (
        <Badge variant="success" size="sm">
          <T context="job status">Passed</T>
        </Badge>
      );
    case "cancelled":
      return (
        <Badge variant="secondary" size="sm">
          <T context="job status">Cancelled</T>
        </Badge>
      );
    case "failed":
      return (
        <Badge variant="error" size="sm">
          {job.endReason === "oom" ? (
            <T context="job status">Out of memory</T>
          ) : job.endReason === "timeout" ? (
            <T context="job status">Timed out</T>
          ) : (
            <T context="job status">Failed</T>
          )}
        </Badge>
      );
  }
}

function JobLogView({ host, job }: { readonly host: FleetHost; readonly job: LocalJob }) {
  const log = useLocalJobLog(host, job.id, job.status !== "queued" && job.status !== "running");
  return (
    <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted/60 p-2 font-mono text-2xs text-foreground">
      {log.data === null ? (
        (log.error ?? <T>Reading log…</T>)
      ) : log.data.text.length === 0 ? (
        <T>No output yet.</T>
      ) : (
        `${log.data.truncated ? "…\n" : ""}${log.data.text}`
      )}
    </pre>
  );
}
