// Fork: heavy commands go through this machine's local job queue.
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  OrchestratorMcpJobInput,
  OrchestratorMcpJobResult,
  OrchestratorMcpJobRunInput,
  OrchestratorMcpJobRunResult,
} from "@t3tools/contracts/localJobsMcp";
import * as Path from "effect/Path";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ProjectService from "../../../project/ProjectService.ts";
import * as LocalJobRunner from "../../../localJobs/LocalJobRunner.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ProjectService.ProjectService,
  LocalJobRunner.LocalJobRunner,
  Path.Path,
];

const JobRunTool = Tool.make("job_run", {
  description:
    "Queue a heavy shell command (full tests, `scripts/verify`, build, typecheck) on this machine's job queue. Size `memoryGb` and `cpuCores` to the command so jobs pack onto this host's hardware; idle cores stay unthrottled. Returns at once and wakes this thread on end. Out of memory: retry with a higher `memoryGb`.",
  parameters: OrchestratorMcpJobRunInput,
  success: OrchestratorMcpJobRunResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Run a job")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const JobTool = Tool.make("job", {
  description: "Read or cancel jobs from `job_run`. Don't poll: a job's end wakes the thread.",
  parameters: OrchestratorMcpJobInput,
  success: OrchestratorMcpJobResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read or cancel jobs")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const JobsToolkit = Toolkit.make(JobRunTool, JobTool);
