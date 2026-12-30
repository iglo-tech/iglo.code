import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2TurnItem,
  OrchestrationV2UserMessageInputIntent,
} from "@t3tools/contracts/orchestrationV2";

export function withPreviousProviderTurnUsage(
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  next: OrchestrationV2ProviderTurn,
): OrchestrationV2ProviderTurn {
  if (next.tokenUsage !== undefined) return next;
  // OpenCode's final step report omits the context size if the session compacted after that step.
  if (
    next.nativeTurnRef?.driver === "opencode" &&
    next.completedAt !== null &&
    next.turnTokenUsage !== undefined
  )
    return next;
  const tokenUsage = turns.find((turn) => turn.id === next.id)?.tokenUsage;
  return tokenUsage === undefined ? next : { ...next, tokenUsage };
}

type TimelineRun = Pick<OrchestrationV2Run, "id" | "status"> & {
  readonly startedAt?: OrchestrationV2Run["startedAt"] | string;
  readonly usageLimitContinuationOfRunId?: OrchestrationV2Run["usageLimitContinuationOfRunId"];
};
type TimelineRunAttempt = Pick<OrchestrationV2RunAttempt, "runId" | "rootNodeId" | "status">;
type TimelineTurnItem = Pick<OrchestrationV2TurnItem, "type" | "runId" | "nodeId"> & {
  readonly status?: OrchestrationV2TurnItem["status"];
  readonly inputIntent?: OrchestrationV2UserMessageInputIntent;
};

const NON_SUBSTANTIVE_RETRY_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "error",
  "checkpoint",
  "handoff",
  "compaction",
]);

function isNonSubstantiveRetryItem(item: TimelineTurnItem): boolean {
  if (item.type === "user_message") {
    return item.inputIntent === "turn_start";
  }
  return NON_SUBSTANTIVE_RETRY_ITEM_TYPES.has(item.type);
}

function isSupersededEmptyUsageLimitRetry(input: {
  readonly run: TimelineRun;
  readonly runs: ReadonlyArray<TimelineRun>;
  readonly items: ReadonlyArray<TimelineTurnItem>;
}): boolean {
  const { run } = input;
  if (run.status !== "failed" || run.usageLimitContinuationOfRunId === undefined) return false;
  if (
    !input.runs.some(
      (candidate) =>
        candidate.status !== "rolled_back" && candidate.usageLimitContinuationOfRunId === run.id,
    )
  ) {
    return false;
  }
  return !input.items.some(
    (candidate) => candidate.runId === run.id && !isNonSubstantiveRetryItem(candidate),
  );
}

function supersededEmptyUsageLimitRetryRunIds(
  runs: ReadonlyArray<TimelineRun>,
  items: ReadonlyArray<TimelineTurnItem>,
): Set<TimelineRun["id"]> {
  const continuedFrom = new Set<TimelineRun["id"]>();
  for (const run of runs) {
    if (run.status !== "rolled_back" && run.usageLimitContinuationOfRunId !== undefined) {
      continuedFrom.add(run.usageLimitContinuationOfRunId);
    }
  }
  const hidden = new Set<TimelineRun["id"]>();
  for (const run of runs) {
    if (
      run.status === "failed" &&
      run.usageLimitContinuationOfRunId !== undefined &&
      continuedFrom.has(run.id)
    ) {
      hidden.add(run.id);
    }
  }
  if (hidden.size === 0) return hidden;
  for (const item of items) {
    if (item.runId !== null && hidden.has(item.runId) && !isNonSubstantiveRetryItem(item)) {
      hidden.delete(item.runId);
      if (hidden.size === 0) break;
    }
  }
  return hidden;
}

function isOrchestrationV2SupersededInterrupt(input: {
  readonly item: TimelineTurnItem;
  readonly attempts: ReadonlyArray<TimelineRunAttempt>;
  readonly items: ReadonlyArray<TimelineTurnItem>;
}): boolean {
  const { item } = input;
  if (item.type !== "run_interrupt_result" || item.runId === null || item.nodeId === null) {
    return false;
  }

  const isSuperseded = input.attempts.some(
    (attempt) =>
      attempt.runId === item.runId &&
      attempt.rootNodeId === item.nodeId &&
      attempt.status === "superseded",
  );
  if (!isSuperseded) {
    return false;
  }

  // Show paired stop-then-steer results; hide legacy plain-steer results without matching requests.
  const hasMatchingRequest = input.items.some(
    (candidate) =>
      candidate.type === "run_interrupt_request" &&
      candidate.status !== "cancelled" &&
      candidate.runId === item.runId,
  );
  return !hasMatchingRequest;
}

// A run that started received its queued input, even if recovery cancelled it later.
function isHeldRun(run: TimelineRun): boolean {
  return run.status === "queued" || (run.status === "cancelled" && run.startedAt == null);
}

export function isOrchestrationV2TurnItemVisible(input: {
  readonly item: TimelineTurnItem;
  readonly runs: ReadonlyArray<TimelineRun>;
  readonly attempts: ReadonlyArray<TimelineRunAttempt>;
  readonly items: ReadonlyArray<TimelineTurnItem>;
}): boolean {
  const { item } = input;
  // Runs are in ordinal order, so a streaming item's run is usually the last one.
  const run = item.runId === null ? undefined : input.runs.findLast(({ id }) => id === item.runId);
  if (run?.status === "rolled_back") return false;
  if (
    run !== undefined &&
    isSupersededEmptyUsageLimitRetry({ run, runs: input.runs, items: input.items })
  ) {
    return false;
  }

  // A steer can return to the queue before delivery. Keep its retained item out
  // of conversation history until its run starts; cancelled undelivered inputs stay hidden.
  if (
    item.type === "user_message" &&
    item.inputIntent === "queued_turn" &&
    run !== undefined &&
    isHeldRun(run)
  ) {
    return false;
  }

  return !isOrchestrationV2SupersededInterrupt({
    item,
    attempts: input.attempts,
    items: input.items,
  });
}

export function createOrchestrationV2TurnItemVisibility(input: {
  readonly runs: ReadonlyArray<TimelineRun>;
  readonly attempts: ReadonlyArray<TimelineRunAttempt>;
  readonly items: ReadonlyArray<TimelineTurnItem>;
}): (item: TimelineTurnItem) => boolean {
  const statuses = new Map<TimelineRun["id"], TimelineRun["status"]>();
  for (const run of input.runs) {
    if (run.status === "rolled_back" || isHeldRun(run)) statuses.set(run.id, run.status);
    else statuses.delete(run.id);
  }
  const supersededEmptyRetries = supersededEmptyUsageLimitRetryRunIds(input.runs, input.items);
  const supersededRoots = new Map<
    TimelineRunAttempt["runId"],
    Set<TimelineRunAttempt["rootNodeId"]>
  >();
  for (const attempt of input.attempts) {
    if (attempt.status !== "superseded") continue;
    let roots = supersededRoots.get(attempt.runId);
    if (roots === undefined) supersededRoots.set(attempt.runId, (roots = new Set()));
    roots.add(attempt.rootNodeId);
  }
  if (statuses.size === 0 && supersededEmptyRetries.size === 0 && supersededRoots.size === 0) {
    return () => true;
  }
  const interruptRuns = new Set<TimelineTurnItem["runId"]>();
  if (supersededRoots.size > 0) {
    for (const item of input.items) {
      if (item.type === "run_interrupt_request" && item.status !== "cancelled") {
        interruptRuns.add(item.runId);
      }
    }
  }
  return (item) => {
    const status = item.runId === null ? undefined : statuses.get(item.runId);
    if (status === "rolled_back") return false;
    if (item.runId !== null && supersededEmptyRetries.has(item.runId)) return false;
    if (
      (status === "queued" || status === "cancelled") &&
      item.type === "user_message" &&
      item.inputIntent === "queued_turn"
    )
      return false;
    return !(
      item.type === "run_interrupt_result" &&
      item.runId !== null &&
      item.nodeId !== null &&
      supersededRoots.get(item.runId)?.has(item.nodeId) === true &&
      !interruptRuns.has(item.runId)
    );
  };
}

const INTERIM_NARRATION_START_RE =
  /^(?:now )?(?:let me|i(?:['’]ll| will| am|['’]m) (?:now |going to )?(?:check|read|look|inspect|run|search|edit|update|fix|test|verify|start|open|create|write|build|investigate|fetch|pull|push|commit|wait|watch|review|compare|trace|find|grep|scan|query|continue|proceed|try|clean|kill|stop)|i(?:['’]m| am) (?:now |still |currently )?(?:checking|reading|looking|inspecting|running|searching|editing|updating|fixing|testing|verifying|starting|opening|creating|writing|building|investigating|fetching|pulling|pushing|committing|waiting|watching|reviewing|comparing|tracing|finding|grepping|scanning|querying|continuing|proceeding|trying|cleaning|killing|stopping))\b/i;
// "Let me" also opens answers and sign-offs, such as "Let me be clear: ..." or "Let me know ...".
const ANSWER_OPENER_RE =
  /^(?:now )?let me\s+(?:just |briefly )?(?:take a (?:moment|second) to )?(?:know|be (?:clear|honest|direct|upfront|explicit)|summari[sz]e|explain|clarify|recap|answer|restate|reiterate)\b/i;

/** First-person progress notes such as "Let me check" or "I'm running". English only. */
export function looksLikeInterimNarration(text: string): boolean {
  const trimmed = text.trim();
  return INTERIM_NARRATION_START_RE.test(trimmed) && !ANSWER_OPENER_RE.test(trimmed);
}
