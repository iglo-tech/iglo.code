import { Link } from "@tanstack/react-router";
import {
  DOCTOR_FRESH_MS,
  type HostCheckResult,
  type HostHealthHistory,
  type HostIncident,
  type DoctorStatus,
} from "@t3tools/contracts/hostHealth";
import { T, useGT } from "gt-react";
import { HistoryIcon, StethoscopeIcon } from "lucide-react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { formatBytes } from "../../lib/formatBytes";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import type { FleetHost } from "./fleetHosts";
import { HealthCard } from "./HealthCard";
import { useHostCheck } from "./useHostCheck";
import { useExpired } from "./useStaleSample";

function Status({ status }: { readonly status: typeof DoctorStatus.Type }) {
  const gt = useGT();
  return (
    <Badge variant={status === "ok" ? "success" : status === "warn" ? "warning" : "error"}>
      {status === "ok" ? gt`Passed` : status === "warn" ? gt`Warning` : gt`Failed`}
    </Badge>
  );
}

function CheckResult({
  host,
  result,
  format,
}: {
  readonly host: FleetHost;
  readonly result: HostCheckResult;
  readonly format: (at: number) => string;
}) {
  const gt = useGT();
  const { doctor, journal } = result;
  const expired = useExpired(
    host,
    "checkedAt" in doctor ? doctor.checkedAt : undefined,
    DOCTOR_FRESH_MS,
  );
  const unavailable = {
    unsupported: gt`Doctor not configured`,
    inaccessible: gt`Doctor inaccessible`,
    timeout: gt`Doctor timed out`,
    invalid: gt`Invalid doctor report`,
    "unknown-version": gt`Unknown report version`,
  };
  return (
    <div className="flex flex-col gap-2 border-t border-border/60 pt-3" role="status">
      {"checks" in doctor ? (
        <details open>
          <summary className="cursor-pointer">
            <span className="inline-flex flex-wrap items-center gap-2 align-middle">
              {expired || doctor.state === "stale" ? (
                <Badge variant="outline">
                  <T>Stale</T>
                </Badge>
              ) : (
                <Status status={doctor.status} />
              )}
              <span className="text-muted-foreground">{format(doctor.checkedAt)}</span>
            </span>
          </summary>
          <ul className="@container mt-2 grid max-h-64 gap-2 overflow-auto">
            {doctor.checks.map((check) => (
              <li
                key={check.id}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 @md:flex"
              >
                <code>{check.id}</code>
                <span className="col-span-2 row-start-2 flex flex-wrap gap-x-2 tabular-nums text-muted-foreground">
                  {check.id === "memory.oom" ? (
                    <span>
                      <T>Past 30 days</T>
                    </span>
                  ) : null}
                  {check.metrics.map(({ name, value }) => (
                    <span key={name}>
                      {name} {name.endsWith("Bytes") ? formatBytes(value) : value}
                    </span>
                  ))}
                </span>
                <span className="ml-auto">
                  {expired || doctor.state === "stale" ? (
                    check.status
                  ) : (
                    <Status status={check.status} />
                  )}
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : (
        <p>{unavailable[doctor.state]}</p>
      )}
      {journal === "read" ? null : (
        <p className="text-muted-foreground">
          {journal === "timeout" ? gt`System log timed out` : gt`System log unavailable`}
        </p>
      )}
    </div>
  );
}

export function HostIncidents({
  host,
  history,
  refresh,
  sampledAt,
  stale,
}: {
  readonly host: FleetHost;
  readonly history: HostHealthHistory | null;
  readonly refresh: () => void;
  readonly sampledAt: number;
  readonly stale: boolean;
}) {
  const gt = useGT();
  const { allowed, pending, result, check, canReadThreads } = useHostCheck(host, refresh);
  const timestampFormat = usePrimarySettings((s) => s.timestampFormat);
  const format = (at: number) =>
    Number.isSafeInteger(at) && at >= 0 && at <= 8640000000000000
      ? formatDateTimeTimestamp(new Date(at).toISOString(), timestampFormat)
      : "–";
  const labels: Record<HostIncident["kind"], string> = {
    "cgroup-oom": gt`Cgroup OOM kill · job unknown`,
    "system-oom": gt`System out of memory`,
    "agent-oom": gt`Agent killed · out of memory`,
    interrupted: gt`Run interrupted`,
    restart: gt`Service restart scheduled`,
    "memory-limit": gt`Agent memory limit reached`,
    "task-limit": gt`Task limit reached`,
  };
  const incidents = history?.incidents;
  const thread = gt`Open thread`;
  return (
    <HealthCard.Root className="gap-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <HistoryIcon className="size-4 text-muted-foreground" />
          <T>Recent incidents</T>
        </h3>
        {allowed ? (
          <Button size="sm" variant="outline" disabled={pending} onClick={() => void check()}>
            <StethoscopeIcon />
            {pending ? gt`Checking…` : gt`Check host`}
          </Button>
        ) : null}
      </div>
      {stale ? (
        <p role="status">
          <T>Current health unknown</T> · {format(sampledAt)}
        </p>
      ) : null}
      {history === null ? null : !incidents ? (
        <p className="text-muted-foreground">
          <T>Incident history unavailable</T>
        </p>
      ) : incidents.length === 0 ? (
        <p className="text-muted-foreground">
          <T>No incidents recorded in this period.</T>
        </p>
      ) : (
        <ol className="@container max-h-44 divide-y divide-border/60 overflow-auto">
          {incidents.map(({ at, kind, threadId, limit }, index) => (
            <li
              className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-2 first:pt-0 last:pb-0 @lg:flex"
              key={[kind, at, index].join("-")}
            >
              <span className="col-span-2 text-muted-foreground tabular-nums">{format(at)}</span>
              <span>
                {labels[kind]}
                {limit === undefined
                  ? null
                  : " · " + (kind === "memory-limit" ? formatBytes(limit) : limit)}
              </span>
              {canReadThreads && threadId ? (
                <span className="ml-auto underline underline-offset-2">
                  {host.viaEnvironmentId === null ? (
                    <Link
                      to="/$environmentId/$threadId"
                      params={{ environmentId: host.environmentId, threadId }}
                    >
                      {thread}
                    </Link>
                  ) : (
                    <Link
                      to="/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId"
                      params={{
                        viaEnvironmentId: host.viaEnvironmentId,
                        linkedEnvironmentId: host.environmentId,
                        linkedThreadId: threadId,
                      }}
                    >
                      {thread}
                    </Link>
                  )}
                </span>
              ) : null}
            </li>
          ))}
        </ol>
      )}
      {history?.memoryMaxBytes === undefined && history?.tasksMax === undefined ? null : (
        <p className="text-muted-foreground">
          <T>Agent limits</T> ·{" "}
          {[
            history.memoryMaxBytes === undefined ? null : formatBytes(history.memoryMaxBytes),
            history.tasksMax === undefined ? null : gt`Tasks ${{ count: history.tasksMax }}`,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}
      {result ? <CheckResult host={host} result={result} format={format} /> : null}
    </HealthCard.Root>
  );
}
