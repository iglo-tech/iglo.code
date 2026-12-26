import {
  isDeliveredProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";

export function manualContinuationInput(
  run: Pick<OrchestrationV2Run, "manualContinuationOfRunId"> | undefined,
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
) {
  let sourceId = run?.manualContinuationOfRunId;
  if (sourceId === undefined) return undefined;
  const runs = new Map(projection.runs.map((source) => [source.id, source]));
  const acceptedAttempts = new Set(
    projection.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
  );
  const latestAttempt = (
    runId: OrchestrationV2Run["id"],
    matches: (attempt: (typeof projection.attempts)[number]) => boolean,
  ) =>
    Math.max(
      0,
      ...projection.attempts
        .filter((attempt) => attempt.runId === runId && matches(attempt))
        .map((attempt) => attempt.attemptOrdinal),
    );
  const visited = new Set<OrchestrationV2Run["id"]>();
  const recoveredCommandWakes: string[] = [];
  while (sourceId !== undefined && !visited.has(sourceId)) {
    visited.add(sourceId);
    const source = runs.get(sourceId);
    if (source === undefined) return undefined;
    // A run's recovered results arrived after its prompt. Acceptance covers only earlier results.
    if (source.recoveredCommandWakes)
      recoveredCommandWakes.unshift(...source.recoveredCommandWakes);
    const accepted = latestAttempt(sourceId, (attempt) => acceptedAttempts.has(attempt.id));
    // An accepted attempt delivered everything before it; only a later steering restart's message is unsent.
    const restarted = latestAttempt(sourceId, (attempt) => attempt.reason === "steering_restart");
    if (restarted > accepted || accepted > 0 || source.manualContinuationOfRunId === undefined) {
      return {
        unsentSource: accepted === 0 || restarted > accepted ? source : undefined,
        recoveredCommandWakes,
      };
    }
    sourceId = source.manualContinuationOfRunId;
  }
  return undefined;
}

export function unsentManualContinuationSource(
  ...args: Parameters<typeof manualContinuationInput>
) {
  return manualContinuationInput(...args)?.unsentSource;
}
