import type { Decision, DecisionQueueSnapshot, EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

export interface DecisionEntry {
  readonly environmentId: EnvironmentId;
  readonly decision: Decision;
}

export interface DecisionShelfModel {
  readonly open: ReadonlyArray<DecisionEntry>;
  readonly resolved: ReadonlyArray<DecisionEntry>;
  readonly openCount: number;
  readonly limit: number;
}

const RESOLVED_SHOWN = 20;

const time = (iso: string) => Date.parse(iso) || 0;

/** Merges every environment's queue: open by nearest deadline, then the latest resolutions. */
export function decisionShelfModel(
  snapshots: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly snapshot: DecisionQueueSnapshot | null;
  }>,
): DecisionShelfModel {
  const open: DecisionEntry[] = [];
  const resolved: DecisionEntry[] = [];
  let openCount = 0;
  let limit = 0;
  for (const { environmentId, snapshot } of snapshots) {
    if (snapshot === null) continue;
    openCount += snapshot.openCount;
    limit += snapshot.limit;
    for (const decision of snapshot.decisions) {
      (decision.status === "open" ? open : resolved).push({ environmentId, decision });
    }
  }
  open.sort((a, b) => time(a.decision.deadlineAt) - time(b.decision.deadlineAt));
  resolved.sort(
    (a, b) =>
      time(b.decision.resolution?.at ?? b.decision.createdAt) -
      time(a.decision.resolution?.at ?? a.decision.createdAt),
  );
  return { open, resolved: resolved.slice(0, RESOLVED_SHOWN), openCount, limit };
}

/** When the default applies, as static text the shelf refreshes each minute. */
export function decisionDeadlineLabel(
  deadlineAt: string,
  nowMs: number,
  resolve: MessageResolver = m,
): string {
  const minutes = Math.ceil((time(deadlineAt) - nowMs) / 60_000);
  if (minutes <= 0) return resolve(msg("Default applies now"));
  if (minutes < 60) return resolve(msg`Default in ${{ minutes }}m`);
  const hours = Math.round(minutes / 60);
  if (hours < 24) return resolve(msg`Default in ${{ hours }}h`);
  return resolve(msg`Default in ${{ days: Math.round(hours / 24) }}d`);
}

function decisionOptionLabel(decision: Decision, optionId: string | null): string | null {
  return decision.options.find((option) => option.id === optionId)?.label ?? null;
}

/** How a resolved decision ended, for its row and its dialog. */
export function decisionOutcomeLabel(decision: Decision, resolve: MessageResolver = m): string {
  const chosen = decisionOptionLabel(decision, decision.resolution?.optionId ?? null);
  switch (decision.resolution?.by) {
    case "deadline":
      return chosen === null
        ? resolve(msg("Default applied"))
        : resolve(msg`Default applied: ${{ option: chosen }}`);
    case "submitter":
      return resolve(msg("Withdrawn by the agent"));
    case "agent":
      return chosen === null
        ? resolve(msg("Answered by an agent"))
        : resolve(msg`Answered by an agent: ${{ option: chosen }}`);
    case "user":
      return chosen === null
        ? resolve(msg("Answered"))
        : resolve(msg`Answered: ${{ option: chosen }}`);
    default:
      return resolve(msg("Open"));
  }
}
