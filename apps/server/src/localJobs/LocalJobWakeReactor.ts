import * as Cause from "effect/Cause";
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import { type LocalJob } from "@t3tools/contracts/localJobs";
import {
  type OrchestrationV2DomainEvent,
  RUN_STOPPED_BY_USER_REASON,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as LocalJobRunner from "./LocalJobRunner.ts";

const SUMMARY_COMMAND_CHARS = 80;

function wakeSummary(job: LocalJob): string {
  const name = job.label ?? job.command;
  const short =
    name.length <= SUMMARY_COMMAND_CHARS ? name : `${name.slice(0, SUMMARY_COMMAND_CHARS - 1)}…`;
  switch (job.status) {
    case "succeeded":
      return `Job passed: ${short}`;
    case "cancelled":
      return `Job cancelled: ${short}`;
    default:
      return job.endReason === "oom" ? `Job ran out of memory: ${short}` : `Job failed: ${short}`;
  }
}

/** A Stop, an archive or a delete ends the thread's work, its jobs included. Idle stops do not. */
const endsThreadWork = (event: OrchestrationV2DomainEvent) =>
  event.type === "thread.archived" ||
  event.type === "thread.deleted" ||
  (event.type === "turn-item.updated" &&
    event.payload.type === "run_interrupt_request" &&
    event.payload.idleStop === undefined &&
    event.payload.message === RUN_STOPPED_BY_USER_REASON);

/**
 * Wakes the thread that queued a job once the job ends, as a delegated task's completion does, and
 * cancels the jobs of a thread that is stopped, archived or deleted.
 */
export class LocalJobWakeReactor extends Context.Service<
  LocalJobWakeReactor,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("t3/localJobs/LocalJobWakeReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const runner = yield* LocalJobRunner.LocalJobRunner;

  const wake = Effect.fn("LocalJobWakeReactor.wake")(function* (
    completion: LocalJobRunner.LocalJobCompletion,
  ) {
    const { job, report } = completion;
    if (job.threadId === null) return;
    // The job may end just before the archive or delete that would have cancelled it.
    const thread = yield* engine.getThreadShell(job.threadId);
    if (thread === null || thread.archivedAt !== null) return;
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:local-job:${job.id}`),
      threadId: job.threadId,
      messageId: MessageId.make(`message:local-job:${job.id}`),
      text: report,
      notification: {
        source: { kind: "command" },
        ...(completion.sourceRunId && { sourceRunId: completion.sourceRunId }),
        outcome:
          job.status === "succeeded"
            ? "completed"
            : job.status === "cancelled"
              ? "cancelled"
              : "failed",
        summary: wakeSummary(job),
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const start: LocalJobWakeReactor["Service"]["start"] = Effect.fn("LocalJobWakeReactor.start")(
    function* () {
      yield* forkParked(
        Stream.runForEach(runner.completions, (completion) =>
          wake(completion).pipe(
            Effect.ensuring(completion.delivered),
            Effect.catchCause((cause) =>
              Effect.logWarning("waking a thread for a finished local job failed", {
                jobId: completion.job.id,
                cause: Cause.pretty(cause),
              }),
            ),
          ),
        ),
      );
      yield* forkParked(
        Stream.runForEach(engine.streamReactorEvents("withTurnItems"), (event) =>
          endsThreadWork(event) ? runner.cancelThread(event.threadId) : Effect.void,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("local job thread event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return LocalJobWakeReactor.of({ start });
});

export const layer = Layer.effect(LocalJobWakeReactor, make);
