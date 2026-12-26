import { IsoDateTime, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";

import { ThreadSignalEvent, ThreadWatchEvent } from "../../../orchestration-v2/ThreadWatchStore.ts";
import { ThreadWatchService } from "../../../orchestration-v2/ThreadWatchService.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const common = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService,
    ThreadWatchService,
  ],
};
const target = { threadId: ThreadId };

const WatchThread = Tool.make("watch_thread", {
  ...common,
  description:
    "Watch an independent lead in this thread's project. Register before sending its task. Blockers, decisions and unfinished terminal failures can wake you in a batch. Done wakes only with wakeOnDone. manageContext opts both threads into role-based idle compaction.",
  parameters: Schema.Struct({
    ...target,
    wakeOnDone: Schema.Boolean,
    manageContext: Schema.Boolean,
  }),
  success: Schema.Struct({ watching: Schema.Literal(true) }),
})
  .annotate(Tool.Title, "Watch a lead thread")
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const UnwatchThread = Tool.make("unwatch_thread", {
  ...common,
  description: "Remove this thread's watch on a lead and discard its undelivered updates.",
  parameters: Schema.Struct(target),
  success: Schema.Struct({ removed: Schema.Boolean }),
})
  .annotate(Tool.Title, "Stop watching a lead thread")
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const WatchedThreads = Tool.make("watched_threads", {
  ...common,
  description:
    "Read the current status of each lead this thread watches, including silent completion. Use when acting on work or a wake.",
  parameters: Schema.Record(Schema.String, Schema.Never),
  success: Schema.Struct({
    threads: Schema.Array(
      Schema.Struct({
        ...target,
        wakeOnDone: Schema.Boolean,
        manageContext: Schema.Boolean,
        status: Schema.NullOr(
          Schema.Struct({
            event: ThreadWatchEvent,
            summary: Schema.String,
            updatedAt: IsoDateTime,
          }),
        ),
      }),
    ),
  }),
})
  .annotate(Tool.Title, "Read watched thread statuses")
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ThreadSignal = Tool.make("thread_signal", {
  ...common,
  description:
    "Record this lead's status for its coordinator. Use blocked for a blocker needing intervention, decision for a decision the coordinator owns, done when assigned work is complete, or resolved to silently clear an obsolete blocker. Keep it short. Routine progress, test results and PR updates need no signal.",
  parameters: Schema.Struct({
    event: ThreadSignalEvent,
    summary: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  }),
  success: Schema.Struct({ recorded: Schema.Boolean }),
})
  .annotate(Tool.Title, "Signal lead status")
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ThreadWatchToolkit = Toolkit.make(
  WatchThread,
  UnwatchThread,
  WatchedThreads,
  ThreadSignal,
);
