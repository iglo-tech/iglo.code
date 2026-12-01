import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

type Shell = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "id"
  | "connectionPhase"
  | "runtime"
  | "archivedAt"
  | "delegatedFrom"
  | "handoff"
>;

/** Reconnecting or refused; `offline` means this device lost its network, not the machine. */
const unreachable = (phase: Shell["connectionPhase"]) =>
  phase === "reconnecting" || phase === "error";

/**
 * Unreachable machines that work on a reachable machine is stuck behind, as a stable key: a task
 * delegated there that was still working, or a thread moving there. A machine that is simply
 * off is not a problem, even with its own threads mid-run.
 */
export function unresponsiveMachinesKey(shells: ReadonlyArray<Shell>): string {
  const phases = new Map<string, Shell["connectionPhase"]>();
  const waiting = new Set<string>();
  for (const shell of shells) {
    phases.set(shell.environmentId, shell.connectionPhase);
    if (shell.connectionPhase === "connected" && shell.archivedAt === null) {
      waiting.add(`${shell.environmentId}:${shell.id}`);
    }
  }
  const machines = new Set<string>();
  for (const shell of shells) {
    const parent = shell.delegatedFrom;
    if (
      parent != null &&
      unreachable(shell.connectionPhase) &&
      shell.archivedAt === null &&
      threadRuntimeIsActive(shell.runtime) &&
      waiting.has(`${parent.environmentId}:${parent.threadId}`)
    ) {
      machines.add(shell.environmentId);
    }
    const move = shell.handoff;
    if (
      (move?.state === "pending" || move?.state === "departing") &&
      waiting.has(`${shell.environmentId}:${shell.id}`) &&
      unreachable(phases.get(move.environmentId))
    ) {
      machines.add(move.environmentId);
    }
  }
  return [...machines].toSorted().join(" ");
}
