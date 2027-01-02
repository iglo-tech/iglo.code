import type { NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_PROVIDER_STALLED_CODE,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

export interface StuckWorkLimits {
  /** No provider event, running tool, background work or pending request for this long. */
  readonly silence: Duration.Duration;
  /** From handing the prompt to the provider to its turn. */
  readonly start: Duration.Duration;
  /** One tool call before its thread is asked whether that is intended. */
  readonly longTool: Duration.Duration;
  /** A linked machine that runs a bot's work and does not answer. */
  readonly unreachable: Duration.Duration;
}

const LIMITS: StuckWorkLimits = {
  silence: Duration.minutes(15),
  start: Duration.minutes(2),
  longTool: Duration.minutes(60),
  unreachable: Duration.minutes(60),
};

/** Divides every limit, so a test server can show a real hang without waiting for it. */
const TEST_SPEEDUP_VARIABLE = "IGLO_CODE_TEST_STUCK_WORK_SPEEDUP";

export const StuckWorkLimits = Context.Reference<StuckWorkLimits>(
  "t3/orchestration-v2/StuckWorkLimits",
  {
    defaultValue: () => {
      const speedup = Number(process.env[TEST_SPEEDUP_VARIABLE]);
      if (!(speedup > 1)) return LIMITS;
      const faster = (limit: Duration.Duration) =>
        Duration.millis(Duration.toMillis(limit) / speedup);
      return {
        silence: faster(LIMITS.silence),
        start: faster(LIMITS.start),
        longTool: faster(LIMITS.longTool),
        unreachable: faster(LIMITS.unreachable),
      };
    },
  },
);

const SLICE_MS = 60_000;
const HOST_SLEEP_TOLERANCE_MS = 30_000;

/** Sleeps one slice of `limit`. Returns the time that counts: none when the host slept through it. */
export const awakeSlice = Effect.fnUntraced(function* (limit: Duration.Duration) {
  const slice = Math.min(SLICE_MS, Math.max(1, Duration.toMillis(limit) / 15));
  const before = yield* Clock.currentTimeMillis;
  yield* Effect.sleep(Duration.millis(slice));
  const elapsed = (yield* Clock.currentTimeMillis) - before;
  return elapsed > slice + HOST_SLEEP_TOLERANCE_MS ? 0 : slice;
});

export const RETRY_PROMPT =
  "Your last turn ended before it finished. Continue where you left off. Before you repeat anything that changes state, check what already took effect: the git status and log, open and merged pull requests, releases, and commands that may still be running. If you cannot tell, say so instead of repeating it.";

export const isStalledRun = (
  run: OrchestrationV2Run,
  turnItems: Parameters<typeof latestRootProviderFailure>[1],
) => latestRootProviderFailure(run, turnItems)?.code === ORCHESTRATION_V2_PROVIDER_STALLED_CODE;

/** A stalled run that iglo.code may still retry by itself. */
export const mayRetryStalledRun = (...[run, turnItems]: Parameters<typeof isStalledRun>) =>
  run.stallRetryOfRunId === undefined && isStalledRun(run, turnItems);

/** The work never reached a provider, so only repeating the setup moves it on. */
export const isSetupFailure = (failure: OrchestrationV2ProviderFailure | null) =>
  failure?.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE;

/** The run this one carries on: after a restart or a stall, a usage limit, or by its owner's choice. */
export const continuedRunId = (run: OrchestrationV2Run) =>
  run.restartContinuationOfRunId ??
  run.usageLimitContinuationOfRunId ??
  run.manualContinuationOfRunId;

/** Whether a bot's work that stands still gets a card. Without one, a failed task ends as before. */
export const OwnerCardsAvailable = Context.Reference<boolean>(
  "t3/orchestration-v2/OwnerCardsAvailable",
  { defaultValue: () => false },
);

/** A bot's failed work that only its owner, or a usage-limit reset, moves on. */
export interface BotStandstill {
  readonly botId: string;
  readonly thread: OrchestrationV2AppThread;
  readonly run: OrchestrationV2Run;
  readonly failure: OrchestrationV2ProviderFailure | null;
  /** It resumes by itself when the usage limit resets. */
  readonly resumes: boolean;
  /** Its provider is turned off in settings, so not even a limit reset moves it on. */
  readonly providerOff: boolean;
  /** The local parent's open task this work is for. */
  readonly task: { readonly parentThreadId: ThreadId; readonly taskId: NodeId } | undefined;
}

/** A standstill, including one that something else holds for now. */
export interface BotIncident extends BotStandstill {
  /** A question, background work, a delegated task or a continuation may still move it on. */
  readonly held: boolean;
}

/** Names the notice that one failed run of a delegated task stands still. */
export const standstillNoticeKey = (taskId: NodeId, runId: RunId) =>
  `stuck-work:${taskId}:${runId}`;

/** What a parent is told once about a delegated task that stands still until the owner decides. */
export const waitsForOwnerNotice = (taskId: NodeId) =>
  `Delegated task ${taskId} stopped working and waits for the owner, who already has a card for it with a retry and a choice of model. Do not redo its work, do not delegate it again, and do not wait for it: carry on with what does not depend on it, or end your turn. Its result reaches you by itself if it continues. Use task_cancel only if it is no longer needed.`;

/** One call the agent waits for, as opposed to a subagent or a request a person answers. */
export const TOOL_ITEM_TYPES = [
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

/**
 * Open items that explain why a turn says nothing. Edits and searches take seconds, and some
 * providers open them while the model still writes their input, so they explain nothing.
 */
export const SILENT_ITEM_TYPES = [
  "command_execution",
  "dynamic_tool",
  "subagent",
  "approval_request",
  "user_input_request",
  "secret_request",
  "link_request",
  "handoff_request",
  "feedback_request",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

/** Anything a provider can produce in a turn. A run without one never got past its prompt. */
export const PROVIDER_OUTPUT_ITEM_TYPES = [
  ...SILENT_ITEM_TYPES,
  "file_change",
  "file_search",
  "web_search",
  "assistant_message",
  "reasoning",
  "proposed_plan",
  "todo_list",
  "compaction",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;
