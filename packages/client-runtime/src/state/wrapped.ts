import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { UsageDay, type UsageSummary } from "@t3tools/contracts/usage";
import { WRAPPED_UNTIL } from "@t3tools/shared/wrappedEveryone";
import {
  type WrappedMachineSource,
  wrappedMachines,
  wrappedSpendSince,
} from "@t3tools/shared/wrappedMachines";
import {
  buildWrappedReport,
  WRAPPED_MIN_PROMPTS,
  type WrappedReport,
} from "@t3tools/shared/wrappedReport";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { type createServerEnvironmentAtoms, isUnknownRequestTag } from "./server.ts";
import type { createEnvironmentSessionAtoms } from "./session.ts";

export interface WrappedAtomOptions {
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly sessionStateAtom: ReturnType<typeof createEnvironmentSessionAtoms>["sessionStateAtom"];
  readonly server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "configValueAtom" | "usageSummary" | "wrappedHistory"
  >;
}

type SessionState = Atom.Type<ReturnType<WrappedAtomOptions["sessionStateAtom"]>>;

const canReadWrapped = (session: Extract<SessionState, { readonly _tag: "Success" }>) =>
  sessionGrantsScope(session.value, AuthDiagnosticsReadScope) &&
  sessionGrantsScope(session.value, AuthOrchestrationReadScope);

/**
 * What a machine can add to Wrapped. `outdated` runs a iglo.code from before Wrapped, and `denied`
 * is connected without permission to read its history.
 */
export type WrappedMachineStatus =
  | "ready"
  | "loading"
  | "offline"
  | "outdated"
  | "denied"
  | "failed";

export interface EnvironmentWrappedStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly status: WrappedMachineStatus;
}

const STATUS_ORDER = ["ready", "loading", "outdated", "denied", "failed", "offline"] as const;

const byShortLabel = (a: { readonly label: string }, b: { readonly label: string }) =>
  a.label.trim().length - b.label.trim().length || a.label.localeCompare(b.label);

/** One row per machine name. A machine saved twice shows its better connection. */
export function deduplicateWrappedEnvironments<
  T extends Pick<EnvironmentWrappedStatus, "label" | "status">,
>(environments: readonly T[]): readonly T[] {
  const byLabel = new Map<string, T>();
  for (const env of environments) {
    const key = env.label.trim().toLowerCase();
    const existing = byLabel.get(key);
    if (!existing || STATUS_ORDER.indexOf(env.status) < STATUS_ORDER.indexOf(existing.status)) {
      byLabel.set(key, env);
    }
  }
  return Array.from(byLabel.values()).sort(byShortLabel);
}

export interface WrappedView {
  readonly environments: readonly EnvironmentWrappedStatus[];
  readonly isPending: boolean;
  /** A machine is still being read. The story can start without it once `isPending` ends. */
  readonly isLoading: boolean;
  /** Everything the ready machines know, as one year. Null while `isPending`. */
  readonly report: WrappedReport | null;
}

/** How long the start page waits for every machine before it offers to start without the rest. */
const PATIENCE = "5 seconds";

/** A first scan of every agent's history can take minutes. The story starts without it after this. */
const USAGE_PATIENCE = "8 seconds";

const LAST_AT = Date.parse(WRAPPED_UNTIL) - 1;
const utcDay = (at: number) => UsageDay.make(DateTime.formatIsoDateUtc(DateTime.makeUnsafe(at)));

export function createWrappedViewAtom(options: WrappedAtomOptions) {
  return Atom.family((timeZone: string) => {
    // Adding up a year takes over 100 ms with many machines, and this atom follows every
    // connection, setting and usage update of each one.
    let built: {
      readonly histories: ReadonlyArray<WrappedMachineSource["history"]>;
      readonly report: WrappedReport;
    } | null = null;
    const buildReport = (histories: ReadonlyArray<WrappedMachineSource["history"]>) => {
      if (
        built?.histories.length !== histories.length ||
        histories.some((history, index) => history !== built?.histories[index])
      ) {
        built = { histories, report: buildWrappedReport(histories, timeZone) };
      }
      return built.report;
    };
    const patienceAtom = Atom.make(Effect.sleep(PATIENCE));
    const usagePatienceAtom = Atom.make(Effect.sleep(USAGE_PATIENCE));
    return Atom.make((get): WrappedView => {
      const sources: WrappedMachineSource[] = [];
      const read = (
        environmentId: EnvironmentId,
        { connection, entry, serverConfig }: EnvironmentPresentation,
      ): WrappedMachineStatus => {
        const { label } = entry.target;
        const isConnected = connection.phase === "connected";
        const session = isConnected ? get(options.sessionStateAtom(environmentId)) : null;
        if (session?._tag === "Success" && !canReadWrapped(session)) return "denied";
        // A saved year answers at once, also for a machine that is offline now.
        const result = get(options.server.wrappedHistory({ environmentId, input: {} }));
        // Reading it again can fail, and the saved year is still good then.
        const history = Option.getOrNull(AsyncResult.value(result));
        if (history !== null) {
          sources.push({
            environmentId,
            label,
            kind: resolveEnvironmentMachineKind(serverConfig),
            history,
            usage: null,
            hasUnreadAgents: false,
          });
          // The story keeps the report it starts with, so a year with only UTC days waits for the
          // read that replaces it.
          const isReplacing =
            session !== null &&
            session._tag !== "Failure" &&
            result.waiting &&
            history.spend !== undefined &&
            history.spend.byQuarterHour === undefined;
          return isReplacing ? "loading" : "ready";
        }
        if (session === null) {
          // A manual retry starts at "connecting". Background backoff can last indefinitely.
          return connection.phase === "connecting" && serverConfig?.environment.alwaysOn !== false
            ? "loading"
            : "offline";
        }
        if (session._tag === "Initial") return "loading";
        if (session._tag !== "Success") return "failed";
        if (result._tag !== "Failure" || result.waiting) return "loading";
        return isUnknownRequestTag(result.cause) ? "outdated" : "failed";
      };
      const environments = Array.from(
        get(options.presentationsAtom),
        ([environmentId, presentation]): EnvironmentWrappedStatus => ({
          environmentId,
          label: presentation.entry.target.label,
          status: read(environmentId, presentation),
        }),
      );
      const isReading =
        environments.some(({ status }) => status === "loading") &&
        (sources.length === 0 || get(patienceAtom)._tag !== "Success");
      const report =
        isReading || sources.length === 0
          ? null
          : buildReport(sources.map(({ history }) => history));
      // Without a story, or a Spend slide to compare with, no usage is read.
      const since =
        report?.spend && report.prompts >= WRAPPED_MIN_PROMPTS
          ? wrappedSpendSince(sources.map(({ history }) => history))
          : null;
      const counting = new Set<EnvironmentId>();
      const readUsage = (source: WrappedMachineSource, sinceAt: number): UsageSummary | null => {
        const { environmentId } = source;
        // Servers that old can read every agent's history without asking first.
        if (source.history.fromThreads === 1) return null;
        const session = get(options.sessionStateAtom(environmentId));
        if (session._tag === "Success" && !canReadWrapped(session)) return null;
        // As with its history, a machine that is offline counts what was read from it before.
        const result = get(
          options.server.usageSummary({
            environmentId,
            // iglo.code's own spend starts and ends on UTC days, so the rest has to as well.
            input: { sinceDay: utcDay(sinceAt), untilDay: utcDay(LAST_AT), timeZone: "UTC" },
          }),
        );
        if (session._tag === "Success" && (result._tag === "Initial" || result.waiting)) {
          counting.add(environmentId);
        }
        if (result._tag !== "Success") return null;
        const isScanning = result.value.sources.some(({ refreshing }) => refreshing);
        if (isScanning) counting.add(environmentId);
        // Half a scan would make iglo.code's share look too large.
        return isScanning ? null : result.value;
      };
      const counted =
        since === null
          ? sources
          : sources.map((source) => {
              const { environmentId } = source;
              const config = get(options.server.configValueAtom(environmentId));
              const usage = readUsage(source, since);
              return {
                ...source,
                usage,
                hasUnreadAgents:
                  config?.providers.some(
                    ({ instanceId, enabled }) =>
                      enabled &&
                      config.settings.providerInstances[instanceId]?.usageAccess === "denied",
                  ) === true,
              };
            });
      const isPending =
        isReading || (counting.size > 0 && get(usagePatienceAtom)._tag !== "Success");
      const machines = wrappedMachines(counted);
      const shown = environments.map((env): EnvironmentWrappedStatus =>
        counting.has(env.environmentId) ? { ...env, status: "loading" } : env,
      );
      return {
        environments: shown,
        isPending,
        isLoading: shown.some(({ status }) => status === "loading"),
        report:
          isPending || report === null ? null : { ...report, ...(machines ? { machines } : {}) },
      };
    }).pipe(Atom.withLabel(`wrapped:${timeZone}`));
  });
}
