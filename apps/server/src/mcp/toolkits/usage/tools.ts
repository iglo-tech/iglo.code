// Fork: its own toolkit, so upstream's thread tools and `thread_read` stay untouched.
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  OrchestratorMcpThreadUsageInput,
  OrchestratorMcpThreadUsageResult,
} from "@t3tools/contracts/threadUsage";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ThreadUsageService from "../../../usage/ThreadUsageService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const ThreadUsageTool = Tool.make("thread_usage", {
  description:
    "Read token and context usage. For a thread (`threadId`, omit for this one): totals, latest context, per-turn `series`, and `growth`, the median context of the last 5 turns over that of turns 3-7 (`withinTarget`: at most 1.2, judged from 20 turns). With `projectId`: totals per thread, ordered by `sort`. null means not measured.",
  parameters: OrchestratorMcpThreadUsageInput,
  success: OrchestratorMcpThreadUsageResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    ThreadUsageService.ThreadUsageService,
  ],
})
  .annotate(Tool.Title, "Read thread token usage")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const UsageToolkit = Toolkit.make(ThreadUsageTool);
