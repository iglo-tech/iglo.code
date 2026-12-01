import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

/**
 * Machines the client cannot reach while threads were last seen working there, as a stable key.
 * `offline` is left out: then this device lost its network, not the machine.
 */
export function unresponsiveMachinesKey(
  shells: ReadonlyArray<
    Pick<EnvironmentThreadShell, "environmentId" | "connectionPhase" | "runtime">
  >,
): string {
  const machines = new Set<string>();
  for (const shell of shells) {
    if (
      (shell.connectionPhase === "reconnecting" || shell.connectionPhase === "error") &&
      threadRuntimeIsActive(shell.runtime)
    ) {
      machines.add(shell.environmentId);
    }
  }
  return [...machines].toSorted().join(" ");
}
