import { type LocalJob, type LocalJobPriority } from "@t3tools/contracts/localJobs";
import {
  LOCAL_JOB_DEFAULT_TIMEOUT_MINUTES,
  type OrchestratorMcpJobSummary,
} from "@t3tools/contracts/localJobsMcp";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as LocalJobRunner from "../../../localJobs/LocalJobRunner.ts";
import { durationSeconds, jobOutcomeLine } from "../../../localJobs/localJobQueue.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { assertNotLinked } from "../../linkOrigin.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  assertFullAccess,
  assertLiveCaller,
  isScheduledRun,
  loadCaller,
  readCaller,
  unavailable,
} from "../../threadAccess.ts";
import { JobsToolkit } from "./tools.ts";

const WAIT_LIMIT = Duration.minutes(10);
const DEFAULT_TAIL_LINES = 200;
const GiB = 1024 ** 3;

const round1 = (value: number) => Math.round(value * 10) / 10;

const allocationLabel = (job: LocalJob): string => {
  const parts: Array<string> = [];
  if (job.memoryLimitBytes !== null) parts.push(`${round1(job.memoryLimitBytes / GiB)} GB`);
  if (job.cpuLimitPercent !== null) parts.push(`${round1(job.cpuLimitPercent / 100)} CPU`);
  return parts.length === 0 ? "" : ` (${parts.join(", ")})`;
};

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const summary = (job: LocalJob): OrchestratorMcpJobSummary => ({
  jobId: job.id,
  status: job.status,
  command: job.label ?? job.command,
  queuePosition: job.queuePosition,
  endReason: job.endReason,
  exitCode: job.exitCode,
  durationSeconds: durationSeconds(job),
});

const jobFailure = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "task_not_found", message: error.message });

/** Workflow steps and scheduled tasks yield to work a person is waiting on. */
const priorityOf = (thread: OrchestrationV2ThreadShell): LocalJobPriority =>
  thread.workflowRun !== undefined || thread.lineage.workflowStep === true
    ? "workflow"
    : thread.createdBy === "system"
      ? "scheduled"
      : "interactive";

const ownJob = (job: LocalJob, thread: OrchestrationV2ThreadShell) =>
  job.threadId === thread.id
    ? Effect.succeed(job)
    : Effect.fail(invalid(`Job ${job.id} belongs to another thread.`));

export const layer = McpToolAccess.toLayer(JobsToolkit, {
  job_run: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* loadCaller();
      const thread = caller.caller;
      if (thread === undefined) return yield* invalid("Run jobs from a thread.");
      // A job runs any command without approval, which only a full-access thread may.
      yield* assertFullAccess(
        caller,
        "Jobs run shell commands without approval, so only a full-access/default thread can queue one.",
      );
      yield* assertNotLinked(caller, "run commands on this machine");
      const path = yield* Path.Path;
      let cwd = input.cwd;
      if (cwd === undefined) {
        if (thread.worktreePath !== null) {
          cwd = thread.worktreePath;
        } else {
          const projects = yield* ProjectService.ProjectService;
          const project = yield* projects
            .getById(thread.projectId)
            .pipe(Effect.mapError(unavailable));
          if (Option.isNone(project))
            return yield* invalid("Pass `cwd`: the project was not found.");
          cwd = project.value.workspaceRoot;
        }
      } else if (!path.isAbsolute(cwd)) {
        return yield* invalid("`cwd` must be an absolute path.");
      }
      const runner = yield* LocalJobRunner.LocalJobRunner;
      const submitted = yield* runner.submit({
        command: input.command,
        cwd,
        label: input.label,
        memoryGb: input.memoryGb,
        cpuCores: input.cpuCores,
        profile: input.profile,
        priority: (yield* isScheduledRun(caller.threads, thread).pipe(Effect.mapError(unavailable)))
          ? "scheduled"
          : priorityOf(thread),
        timeoutMinutes: input.timeoutMinutes ?? LOCAL_JOB_DEFAULT_TIMEOUT_MINUTES,
        threadId: thread.id,
        sourceRunId: thread.activeRunId ?? undefined,
        projectId: thread.projectId,
        waitFor: input.wait === true ? WAIT_LIMIT : undefined,
      });
      if (submitted.status !== "queued" && submitted.status !== "running") {
        const report = yield* runner
          .report(submitted.id)
          .pipe(Effect.orElseSucceed(() => jobOutcomeLine(submitted)));
        return { job: summary(submitted), message: report };
      }
      const allocation = allocationLabel(submitted);
      if (input.wait === true) {
        return {
          job: summary(submitted),
          message: `Job ${submitted.id}${allocation} is still ${submitted.status}. iglo.code wakes this thread when it ends; don't poll.`,
        };
      }
      return {
        job: summary(submitted),
        message:
          submitted.status === "queued"
            ? `Job ${submitted.id}${allocation} is queued at position ${submitted.queuePosition}. iglo.code wakes this thread when it ends; don't poll or sleep.`
            : `Job ${submitted.id}${allocation} is running. iglo.code wakes this thread when it ends; don't poll or sleep.`,
      };
    }),
  ),
  job: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const caller = yield* readCaller();
      const thread = caller.caller;
      // Jobs belong to threads; one thread cannot read or cancel another's.
      if (thread === undefined) return yield* invalid("Read jobs from a thread.");
      const runner = yield* LocalJobRunner.LocalJobRunner;
      if (input.action === "list") {
        const snapshot = yield* runner.snapshot;
        const host = yield* runner.hostResources;
        const jobs = yield* runner.threadJobs(thread.id);
        return {
          jobs: jobs.map(summary),
          queue: {
            running: snapshot.running.length,
            queued: snapshot.queued.length,
            maxConcurrentJobs: snapshot.maxConcurrentJobs,
            paused: snapshot.paused,
            memoryBudgetGb:
              snapshot.memoryBudgetBytes === null ? null : round1(snapshot.memoryBudgetBytes / GiB),
            memoryReservedGb: round1(snapshot.memoryReservedBytes / GiB),
            cpuBudgetCores:
              snapshot.cpuBudgetPercent === null ? null : round1(snapshot.cpuBudgetPercent / 100),
            cpuReservedCores: round1(snapshot.cpuReservedPercent / 100),
            hostMemoryAvailableGb:
              host.availableMemoryBytes === null ? null : round1(host.availableMemoryBytes / GiB),
            hostCpuUtilizationPercent:
              host.cpuUtilizationPercent === null ? null : Math.round(host.cpuUtilizationPercent),
          },
        };
      }
      if (input.jobId === undefined)
        return yield* invalid(`Pass \`jobId\` for \`${input.action}\`.`);
      const job = yield* runner.get(input.jobId).pipe(Effect.mapError(jobFailure));
      yield* ownJob(job, thread);
      switch (input.action) {
        case "status":
          return { job: summary(job) };
        case "log": {
          const log = yield* runner
            .log({
              jobId: job.id,
              tailLines: input.tailLines ?? DEFAULT_TAIL_LINES,
              match: input.match,
            })
            .pipe(Effect.mapError(jobFailure));
          return {
            job: summary(job),
            log: log.truncated ? `[earlier output dropped]\n${log.text}` : log.text,
          };
        }
        case "cancel": {
          yield* assertLiveCaller(caller);
          if (caller.scope.client?.access === "read-only") {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "This MCP client was approved for read-only access.",
            });
          }
          yield* assertNotLinked(caller, "cancel this machine's jobs");
          const cancelled = yield* runner.cancel(job.id, "agent").pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "task_not_cancellable",
                  message: error.message,
                }),
            ),
          );
          return { job: summary(cancelled) };
        }
      }
    }),
  ),
});
