import type { HostHealthSnapshot } from "@t3tools/contracts/hostHealth";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { ArrowLeftRightIcon, ChevronRightIcon, NetworkIcon, ServerIcon } from "lucide-react";
import { type CSSProperties, useEffect, useState } from "react";

import { formatBytes } from "../../lib/formatBytes";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { HealthGlyph, healthLabel, healthTone } from "../settings/EnvironmentsMapDetails";
import { DotMatrixChart } from "./DotMatrixChart";
import type { FleetHost } from "./fleetHosts";
import {
  type FleetHostNetwork,
  fleetHostNetwork,
  type FleetLinkProblem,
  fleetMapColumns,
  fleetMapRows,
  type FleetNetwork,
} from "./fleetNetwork";
import { HealthCard } from "./HealthCard";
import { HEALTH_TONES } from "./healthTones";
import {
  formatPercent,
  formatRate,
  formatUptime,
  HOST_HEALTH_RANGE_MS,
  hostHealthStatus,
  hottestSensor,
  usedPercent,
} from "./hostHealthFormat";
import { HostStatusBadge } from "./HostStatusBadge";
import { LocalJobsLine } from "./LocalJobsPanel";
import { WorkingAgentsLine } from "./WorkingAgentsLine";
import { useFleetNetwork, useHostHealthHistory, useHostHealthSnapshot } from "./useHostHealth";

/**
 * The map's wiring, in pixels. A trunk drops from the Fleet node down the left gutter, curves
 * into a bus above each row of cards, and each card branches off that bus with a curve of its
 * own. Only the column count depends on the width, so the lines are plain boxes, never measured.
 */
const TRUNK_X = 28;
const CARDS_X = 52;
const RADIUS = 12;
const BUS_Y = 24;
const ROW_TOP = 68;
const STUB_X = 32;
const GAP = 16;
const MIN_CARD = 320;
const STUB_DROP = ROW_TOP - BUS_Y;

type WireTone = "ok" | "warning" | "critical" | "offline" | "muted";

const WIRE: Record<WireTone, string> = {
  ok: "border-success",
  warning: "border-warning",
  critical: "border-destructive",
  offline: "border-dashed border-muted-foreground/45",
  muted: "border-muted-foreground/40",
};

const DOT: Record<WireTone, string> = {
  ok: "bg-success",
  warning: "bg-warning",
  critical: "bg-destructive",
  offline: "border border-muted-foreground/60 bg-background",
  muted: "bg-muted-foreground/50",
};

const PROBLEMS_SHOWN = 5;
/** How far left of a card a branch's label may reach: short of the trunk in the gutter. */
const PILL_REACH = CARDS_X - TRUNK_X - 8;

export function FleetMap({
  hosts,
  onOpen,
}: {
  readonly hosts: ReadonlyArray<FleetHost>;
  readonly onOpen: (host: FleetHost) => void;
}) {
  const network = useFleetNetwork(hosts);
  const [rowsElement, setRowsElement] = useState<HTMLDivElement | null>(null);
  // Only the column count is kept, so dragging the window re-renders the map at breakpoints only.
  const [columns, setColumns] = useState<number | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the column count follows the canvas width, which only ResizeObserver reports
  useEffect(() => {
    if (rowsElement === null) return;
    return observeResize(rowsElement, ([entry]) => {
      if (entry !== undefined) {
        setColumns(fleetMapColumns(entry.contentRect.width - CARDS_X, MIN_CARD, GAP));
      }
    });
  }, [rowsElement]);

  if (hosts.length === 0) {
    return (
      <p className="p-6 text-sm text-muted-foreground">
        <T>Connect or link another machine to see it here.</T>
      </p>
    );
  }
  const rows = fleetMapRows(hosts, columns ?? 1);
  const backbone: WireTone = hosts.some((host) => host.availability === "live") ? "ok" : "offline";

  return (
    <div className="p-4 sm:p-6">
      <div
        className="rounded-xl border border-border/60 bg-background/50 p-4 sm:p-6"
        style={{
          backgroundImage: "radial-gradient(circle, var(--border) 1px, transparent 1.5px)",
          backgroundSize: "24px 24px",
        }}
      >
        <FleetHub hosts={hosts} network={network} backbone={backbone} />
        <div ref={setRowsElement}>
          {columns === null
            ? null
            : rows.map((row, rowIndex) => (
                <FleetMapRow
                  key={row.map((host) => host.environmentId).join()}
                  hosts={row}
                  columns={columns}
                  last={rowIndex === rows.length - 1}
                  backbone={backbone}
                  network={network}
                  onOpen={onOpen}
                />
              ))}
        </div>
      </div>
    </div>
  );
}

/** A line along one side of a box, drawn as that box's border so dashes and curves come free. */
function Wire({
  tone,
  className,
  style,
}: {
  tone: WireTone;
  className: string;
  style: CSSProperties;
}) {
  return (
    <span
      aria-hidden
      className={cn("pointer-events-none absolute border-0", WIRE[tone], className)}
      style={style}
    />
  );
}

function FleetMapRow({
  hosts,
  columns,
  last,
  backbone,
  network,
  onOpen,
}: {
  readonly hosts: ReadonlyArray<FleetHost>;
  readonly columns: number;
  readonly last: boolean;
  readonly backbone: WireTone;
  readonly network: FleetNetwork;
  readonly onOpen: (host: FleetHost) => void;
}) {
  // Where the last card's branch leaves the bus, in the row's own width.
  const cell = `((100% - ${CARDS_X + (columns - 1) * GAP}px) / ${columns} + ${GAP}px)`;
  const lastStub = `(${CARDS_X + STUB_X}px + ${hosts.length - 1} * ${cell})`;
  return (
    <div className="relative" style={{ paddingTop: ROW_TOP, paddingLeft: CARDS_X }}>
      <Wire
        tone={backbone}
        className="border-l-2"
        style={
          last
            ? { left: TRUNK_X - 1, top: 0, height: BUS_Y - RADIUS }
            : { left: TRUNK_X - 1, top: 0, bottom: 0 }
        }
      />
      <Wire
        tone={backbone}
        className="border-b-2 border-l-2"
        style={{
          left: TRUNK_X - 1,
          top: BUS_Y - RADIUS,
          width: RADIUS + 1,
          height: RADIUS + 1,
          borderBottomLeftRadius: RADIUS,
        }}
      />
      <Wire
        tone={backbone}
        className="border-t-2"
        style={{
          left: TRUNK_X + RADIUS,
          top: BUS_Y - 1,
          width: `calc(${lastStub} - ${TRUNK_X + 2 * RADIUS}px)`,
        }}
      />
      <div
        className="grid items-stretch"
        style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, columnGap: GAP }}
      >
        {hosts.map((host) => (
          <FleetMapCell
            key={host.environmentId}
            host={host}
            network={fleetHostNetwork(network, host.environmentId)}
            onOpen={() => onOpen(host)}
          />
        ))}
      </div>
    </div>
  );
}

function wireTone(
  host: FleetHost,
  snapshot: HostHealthSnapshot | null,
  network: FleetHostNetwork,
  problem: string | null,
): WireTone {
  if (host.availability === "offline") return "offline";
  if (host.availability !== "live") return "muted";
  const health = snapshot === null ? null : hostHealthStatus(snapshot);
  if (health === "critical" || network.tone === "critical") return "critical";
  if (problem || health === "warning" || network.tone === "warning") return "warning";
  // Still reading, or the read failed: green would claim a health nobody has seen.
  return health === null ? "muted" : "ok";
}

function FleetMapCell({
  host,
  network,
  onOpen,
}: {
  readonly host: FleetHost;
  readonly network: FleetHostNetwork;
  readonly onOpen: () => void;
}) {
  const health = useHostHealthSnapshot(host);
  const { stale } = health;
  const tone = wireTone(host, stale ? null : health.data, network, health.problem);
  return (
    <div className="relative flex min-w-0 flex-col">
      <Wire
        tone={tone}
        className="border-t-2 border-r-2"
        style={{
          left: STUB_X - RADIUS,
          top: -STUB_DROP - 1,
          width: RADIUS + 1,
          height: RADIUS + 1,
          borderTopRightRadius: RADIUS,
        }}
      />
      <Wire
        tone={tone}
        className="border-l-2"
        style={{ left: STUB_X - 1, top: -STUB_DROP + RADIUS, height: STUB_DROP - RADIUS }}
      />
      <span
        aria-hidden
        className={cn(
          "absolute z-1 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full",
          DOT[tone],
        )}
        style={{ left: STUB_X, top: 0 }}
      />
      <FleetWirePill
        host={host}
        network={network}
        style={{
          left: STUB_X,
          top: -(STUB_DROP - RADIUS) / 2,
          // Centred on the branch, but a long label never reaches back over the trunk.
          transform: `translate(max(-50%, -${STUB_X + PILL_REACH}px), -50%)`,
        }}
      />
      <FleetHostCard stale={stale} host={host} health={health} network={network} onOpen={onOpen} />
    </div>
  );
}

const PILL =
  "absolute z-1 flex h-5 items-center gap-1 whitespace-nowrap rounded-full border bg-background px-2 text-2xs leading-none";

/** What the card's branch says about its links: a count when they work, trouble when not. */
function FleetWirePill({
  host,
  network,
  style,
}: {
  readonly host: FleetHost;
  readonly network: FleetHostNetwork;
  readonly style: CSSProperties;
}) {
  const gt = useGT();
  if (host.availability === "offline") {
    return (
      <span className={cn(PILL, "border-dashed text-muted-foreground")} style={style}>
        {gt({ context: "machine status" })`Offline`}
      </span>
    );
  }
  const worst = network.problems[0];
  if (worst !== undefined) {
    return (
      <span
        className={cn(
          PILL,
          worst.tone === "critical"
            ? "border-destructive/60 text-destructive"
            : "border-warning/60 text-warning",
        )}
        style={style}
      >
        <HealthGlyph health={worst.health} />
        {gt`${plural({ count: network.problems.length }, { one: part`${{ count: network.problems.length }} link issue`, other: part`${{ count: network.problems.length }} link issues` })}`}
      </span>
    );
  }
  if (!network.known) return null;
  if (network.peers === 0) {
    return (
      <span className={cn(PILL, "text-muted-foreground")} style={style}>
        {gt({ context: "machine has no links to other machines" })`Not linked`}
      </span>
    );
  }
  const linked = gt`${plural({ count: network.peers }, { one: part`Linked with ${{ count: network.peers }} machine`, other: part`Linked with ${{ count: network.peers }} machines` })}`;
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          <span className={cn(PILL, "border-success/60 font-medium text-foreground")} style={style}>
            <ArrowLeftRightIcon aria-hidden className="size-3 text-success" />
            <span aria-hidden>{network.peers}</span>
            <span className="sr-only">{linked}</span>
          </span>
        }
      />
      <TooltipPopup>{linked}</TooltipPopup>
    </Tooltip>
  );
}

function FleetHub({
  hosts,
  network,
  backbone,
}: {
  readonly hosts: ReadonlyArray<FleetHost>;
  readonly network: FleetNetwork;
  readonly backbone: WireTone;
}) {
  const gt = useGT();
  const online = hosts.filter((host) => host.availability !== "offline").length;
  const critical = network.problems.filter((problem) => problem.tone === "critical").length;
  const warning = network.problems.length - critical;
  const attention = network.problems.length > 0 || network.unreadable.length > 0;
  return (
    <div className="relative z-1 flex w-fit max-w-full flex-col rounded-2xl border bg-card shadow-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 py-2.5 pr-3 pl-2.75">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-foreground">
          <NetworkIcon className="size-4" />
        </span>
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground">
            <T>Fleet</T>
          </h2>
          <p className="truncate text-2xs text-muted-foreground">
            {gt`${plural({ count: hosts.length }, { one: part`${{ count: hosts.length }} machine`, other: part`${{ count: hosts.length }} machines` })} · ${{ online }} online`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 sm:ml-4">
          {critical > 0 ? (
            <span className="flex h-5 items-center rounded-full border border-destructive/60 px-2 text-2xs text-destructive">
              {gt`${plural({ count: critical }, { one: part`${{ count: critical }} broken link`, other: part`${{ count: critical }} broken links` })}`}
            </span>
          ) : null}
          {warning > 0 ? (
            <span className="flex h-5 items-center rounded-full border border-warning/60 px-2 text-2xs text-warning">
              {gt`${plural({ count: warning }, { one: part`${{ count: warning }} link to check`, other: part`${{ count: warning }} links to check` })}`}
            </span>
          ) : null}
          {network.problems.length === 0 && network.links > 0 && !network.checking ? (
            <span className="flex h-5 items-center gap-1 rounded-full border border-success/60 px-2 text-2xs text-foreground">
              <ArrowLeftRightIcon aria-hidden className="size-3 text-success" />
              {network.fullyLinked
                ? gt`${plural({ count: network.links }, { one: part`Fully linked · ${{ count: network.links }} link`, other: part`Fully linked · ${{ count: network.links }} links` })}`
                : gt`${plural({ count: network.links }, { one: part`${{ count: network.links }} link working`, other: part`${{ count: network.links }} links working` })}`}
            </span>
          ) : null}
          {network.checking ? (
            <span className="flex h-5 items-center rounded-full border px-2 text-2xs text-muted-foreground">
              {gt`Checking links…`}
            </span>
          ) : null}
        </div>
      </div>
      {attention ? <FleetProblems network={network} /> : null}
      <span
        aria-hidden
        className={cn("absolute -bottom-1 size-2 -translate-x-1/2 rounded-full", DOT[backbone])}
        style={{ left: TRUNK_X - 1 }}
      />
    </div>
  );
}

function FleetProblems({ network }: { readonly network: FleetNetwork }) {
  const gt = useGT();
  const shown = network.problems.slice(0, PROBLEMS_SHOWN);
  const more = network.problems.length - shown.length;
  return (
    <div className="flex flex-col gap-1.5 border-t px-3 py-2.5 text-xs">
      {shown.map((problem) => (
        <FleetProblemRow key={`${problem.fromId}>${problem.toId}`} problem={problem} />
      ))}
      {more > 0 ? (
        <p className="text-2xs text-muted-foreground">
          {gt`${plural({ count: more }, { one: part`and ${{ count: more }} more`, other: part`and ${{ count: more }} more` })}`}
        </p>
      ) : null}
      {network.unreadable.map((machine) => (
        <p key={machine.environmentId} className="text-2xs text-muted-foreground">
          {gt`Could not read the links on ${{ machine: machine.label }}.`}
        </p>
      ))}
      <Link
        to="/settings/connections"
        className="w-fit text-2xs font-medium text-foreground underline-offset-2 hover:underline"
      >
        <T>Manage links</T>
      </Link>
    </div>
  );
}

function FleetProblemRow({ problem }: { readonly problem: FleetLinkProblem }) {
  const gt = useGT();
  const detail =
    problem.health.kind === "failing"
      ? problem.health.detail
      : problem.health.kind === "unreachable"
        ? problem.health.detail
        : null;
  return (
    <div className="flex min-w-0 items-center gap-2">
      <HealthGlyph health={problem.health} />
      <span className="shrink-0 text-foreground">
        {problem.fromLabel} → {problem.toLabel}
      </span>
      <span className={cn("shrink-0", healthTone(problem.health))}>
        {healthLabel(problem.health, gt)}
      </span>
      {detail === null ? null : (
        <span className="min-w-0 max-w-80 truncate text-muted-foreground">{detail}</span>
      )}
    </div>
  );
}

function FleetHostCard({
  stale,
  host,
  health,
  network,
  onOpen,
}: {
  readonly host: FleetHost;
  readonly stale: boolean;
  readonly health: ReturnType<typeof useHostHealthSnapshot>;
  readonly network: FleetHostNetwork;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const snapshot = health.data;
  const live = host.availability === "live";
  const subtitle =
    snapshot === null
      ? host.viaLabel === null
        ? null
        : gt`Linked through ${{ environment: host.viaLabel }}`
      : [
          snapshot.metadata.osVersion,
          gt`up ${{ uptime: formatUptime(snapshot.metadata.uptimeSeconds, resolve) }}`,
          host.viaLabel === null
            ? null
            : gt({
                context: "machine read through another environment",
              })`via ${{ environment: host.viaLabel }}`,
        ]
          .filter((part) => part !== null && part !== "")
          .join(" · ");

  return (
    <button
      type="button"
      onClick={onOpen}
      disabled={!live}
      className="group @container flex min-w-0 flex-1 cursor-pointer flex-col gap-4 rounded-xl border border-border/60 bg-card p-4 text-left shadow-xs transition-colors hover:border-border focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-70 disabled:hover:border-border/60"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
          <ServerIcon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-foreground">{host.label}</p>
          {subtitle === null || subtitle === "" ? null : (
            <p className="truncate text-2xs text-muted-foreground">{subtitle}</p>
          )}
        </div>
        {snapshot === null || (!stale && snapshot.alerts.length === 0) ? null : (
          <span className="@max-[20rem]:order-last @max-[20rem]:w-full">
            <HostStatusBadge snapshot={snapshot} stale={stale} />
          </span>
        )}
        {live ? (
          <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground/60 transition-colors group-hover:text-foreground" />
        ) : null}
      </div>
      {!live ? (
        <p className="text-xs text-muted-foreground">
          {host.availability === "offline" ? (
            <T>Not connected.</T>
          ) : host.availability === "unsupported" ? (
            <T>Update this server to see its health.</T>
          ) : (
            <T>This connection cannot read its diagnostics.</T>
          )}
        </p>
      ) : snapshot === null ? (
        <p className="text-xs text-muted-foreground" role="status">
          {health.error ?? <T>Reading health…</T>}
        </p>
      ) : stale ? (
        <p className="text-xs text-muted-foreground">
          <T>Current health unknown</T>
        </p>
      ) : (
        <>
          {health.problem ? (
            <p role="status" className="text-xs text-warning-foreground wrap-anywhere">
              {health.problem}
            </p>
          ) : null}
          <FleetHostSummary host={host} snapshot={snapshot} />
        </>
      )}
      {live ? (
        <div className="flex min-w-0 flex-col gap-1.5 empty:hidden">
          {stale || snapshot?.workingAgents === undefined ? null : (
            <WorkingAgentsLine count={snapshot.workingAgents} />
          )}
          <LocalJobsLine host={host} />
        </div>
      ) : null}
      {network.problems.length === 0 ? null : (
        <div className="-mt-1 flex flex-col gap-1 text-2xs">
          {network.problems.slice(0, 2).map((problem) => (
            <p
              key={`${problem.fromId}>${problem.toId}`}
              className={cn("flex min-w-0 items-center gap-1.5", healthTone(problem.health))}
            >
              <HealthGlyph health={problem.health} />
              <span className="truncate">
                {problem.fromId === host.environmentId
                  ? gt`Link to ${{ machine: problem.toLabel }}: ${{ status: healthLabel(problem.health, gt) }}`
                  : gt`Link from ${{ machine: problem.fromLabel }}: ${{ status: healthLabel(problem.health, gt) }}`}
              </span>
            </p>
          ))}
        </div>
      )}
    </button>
  );
}

const SUMMARY_ROWS = 6;

function FleetHostSummary({
  host,
  snapshot,
}: {
  readonly host: FleetHost;
  readonly snapshot: HostHealthSnapshot;
}) {
  const gt = useGT();
  const history = useHostHealthHistory(host, "1h").data;
  const root = snapshot.disks[0] ?? null;
  const hottest = hottestSensor(snapshot.sensors);
  const points = history?.points ?? [];
  const timestamps = points.map((point) => point.timestamp);
  const lastAt = timestamps[timestamps.length - 1] ?? 0;
  const toMs = snapshot.sampledAt > lastAt ? snapshot.sampledAt : lastAt;
  const common = {
    timestamps,
    fromMs: toMs - HOST_HEALTH_RANGE_MS["1h"],
    toMs,
    maxGapMs: (history?.resolutionSeconds ?? 10) * 1_000 * 3,
    rows: SUMMARY_ROWS,
    axis: false,
  };
  const memoryTotal = snapshot.memory.totalBytes;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3">
        <div className="flex min-w-0 flex-col gap-2">
          <HealthCard.Hero
            size="md"
            label={<span className={HEALTH_TONES.cpu.title}>{gt`CPU`}</span>}
            value={formatPercent(snapshot.cpu.utilizationPercent)}
          />
          <DotMatrixChart
            {...common}
            tone={HEALTH_TONES.cpu}
            fixedMax={100}
            formatValue={formatPercent}
            series={[
              {
                label: gt`CPU`,
                values: points.map((point) => point.cpuPercent),
                dotClassName: HEALTH_TONES.cpu.dot,
                swatchClassName: HEALTH_TONES.cpu.swatch,
              },
            ]}
          />
        </div>
        <div className="flex min-w-0 flex-col gap-2">
          <HealthCard.Hero
            size="md"
            label={<span className={HEALTH_TONES.memory.title}>{gt`Memory`}</span>}
            value={formatPercent(usedPercent(snapshot.memory.usedBytes, memoryTotal))}
          />
          <DotMatrixChart
            {...common}
            tone={HEALTH_TONES.memory}
            {...(memoryTotal > 0 ? { fixedMax: memoryTotal } : {})}
            formatValue={formatBytes}
            series={[
              {
                label: gt({ context: "memory in use" })`Used`,
                values: points.map((point) => point.memoryUsedBytes),
                dotClassName: HEALTH_TONES.memory.dot,
                swatchClassName: HEALTH_TONES.memory.swatch,
              },
            ]}
          />
        </div>
      </div>
      <HealthCard.Stats>
        <HealthCard.Stat
          label={root === null ? gt`Disk` : gt`Disk ${{ mount: root.mountPoint }}`}
          value={root === null ? "–" : formatPercent(root.usedPercent)}
        />
        <HealthCard.Stat
          label={gt`Network`}
          value={`↓ ${formatRate(snapshot.network.rxBytesPerSec)}`}
        />
        {hottest === null ? (
          <HealthCard.Stat
            label={gt({ context: "system load average" })`Load`}
            value={snapshot.cpu.load1m.toFixed(2)}
          />
        ) : (
          <HealthCard.Stat label={gt`Temperature`} value={`${hottest.value.toFixed(0)} °C`} />
        )}
      </HealthCard.Stats>
    </div>
  );
}
