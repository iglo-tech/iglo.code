import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderThreadId,
  ThreadId,
  EventId,
  RunId,
  ScheduledTaskId,
  MessageId,
} from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { makeProviderThread } from "../../../../testkit/PersistenceFixtures.ts";
import { CodexProviderCapabilities } from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { layerJobs } from "../../../localJobs/LocalJobRunner.testkit.ts";
import * as Stream from "effect/Stream";

import * as LocalJobRunner from "../../../localJobs/LocalJobRunner.ts";
import { EventSinkV2 } from "../../../orchestration-v2/EventSink.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { OrchestratorV2 } from "../../../orchestration-v2/Orchestrator.ts";
import * as Wake from "../../../localJobs/LocalJobWakeReactor.ts";
import { ProjectStoreV2 } from "../../../orchestration-v2/ProjectStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell, idleThreadProjection } from "../../McpToolAccess.testkit.ts";
import * as JobsHandlers from "./handlers.ts";
import { JobsToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:jobs");

const services = Layer.mergeAll(
  layerJobs,
  McpToolkitSupport.makeMcpTestBaseLayer({
    adapterRegistry: ProviderAdapterRegistry.layerSingle(
      McpToolkitSupport.makeScriptedProviderAdapter({
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        model: "gpt-5",
        cwd: process.cwd(),
        capabilities: CodexProviderCapabilities,
        turns: [],
      }),
    ),
  }).pipe(Layer.provide(layerJobs)),
  Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("environment:jobs"),
    requestNamespace: "provider:jobs",
    thread: {
      threadId,
      providerSessionId: "provider:jobs",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["orchestration"] as const),
    issuedAt: 0,
  }),
);
const run = (runtimeMode: RuntimeMode, { scheduled = false, forceStop = false } = {}) =>
  Effect.gen(function* () {
    const runId = RunId.make("run:jobs");
    const providerThreadId = ProviderThreadId.make("provider-thread:jobs");
    const shell = liveThreadShell(threadId, { runtimeMode, activeRunId: runId });
    const projectId = shell.projectId;
    const project = process.cwd();
    const projectStore = yield* ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:jobs"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-06-21T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Project",
        workspaceRoot: project,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-06-21T00:00:00.000Z",
        updatedAt: "2026-06-21T00:00:00.000Z",
      },
    });

    yield* (yield* EventSinkV2).write({
      events: [
        {
          id: EventId.make("seed:thread:jobs"),
          type: "thread.created",
          threadId,
          occurredAt: DateTime.makeUnsafe(0),
          payload: idleThreadProjection(shell).thread,
        },
        {
          id: EventId.make("seed:provider:jobs"),
          type: "provider-thread.updated",
          threadId,
          occurredAt: DateTime.makeUnsafe(0),
          payload: makeProviderThread(threadId, providerThreadId, DateTime.makeUnsafe(0), {
            providerInstanceId: ProviderInstanceId.make("codex"),
          }),
        },
        {
          id: EventId.make("seed:run:jobs"),
          type: "run.created",
          threadId,
          runId,
          occurredAt: DateTime.makeUnsafe(0),
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            providerThreadId,
            userMessageId: MessageId.make("msg:jobs:1"),
            rootNodeId: null,
            activeAttemptId: null,
            status: forceStop ? "completed" : "running",
            requestedAt: DateTime.makeUnsafe(0),
            startedAt: null,
            completedAt: forceStop ? DateTime.makeUnsafe(1) : null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          id: EventId.make("seed:message:jobs"),
          type: "message.updated",
          threadId,
          runId,
          occurredAt: DateTime.makeUnsafe(0),
          payload: {
            id: MessageId.make("msg:jobs:1"),
            threadId,
            runId,
            nodeId: null,
            role: "user",
            text: "test",
            attachments: [],
            streaming: false,
            createdAt: DateTime.makeUnsafe(0),
            updatedAt: DateTime.makeUnsafe(0),
            createdBy: "user",
            creationSource: "web",
            ...(scheduled ? { scheduledTaskId: ScheduledTaskId.make("task:jobs") } : {}),
          },
        },
      ],
    });
    yield* (yield* Wake.LocalJobWakeReactor).start();
    if (forceStop) {
      const runner = yield* LocalJobRunner.LocalJobRunner;
      const job = yield* runner.submit({
        command: "sleep 30",
        label: "Docker e2e",
        cwd: project,
        threadId,
        sourceRunId: runId,
        timeoutMinutes: 1,
      });
      const orchestrator = yield* OrchestratorV2;
      const waitingShell = yield* orchestrator.getThreadShell(threadId);
      expect(waitingShell?.pendingBackgroundTasks).toEqual([
        {
          taskId: job.id,
          runId,
          description: "Running: Docker e2e",
          command: "sleep 30",
          kind: "background_task",
          awaited: true,
        },
      ]);
      const waitingEntries = yield* orchestrator.listActiveThreads(
        undefined,
        undefined,
        undefined,
        undefined,
        ["waiting"],
      );
      expect(waitingEntries.map((entry) => entry.id)).toContain(threadId);
      const liveIndex = yield* (yield* ThreadManagementService).listActiveShellIndex();
      expect(liveIndex.find((entry) => entry.id === threadId)?.mayBeLive).toBe(true);
      yield* (yield* ThreadManagementService).forceStopThread({ threadId, runId });
      expect((yield* runner.get(job.id)).status).toBe("cancelled");
      const stoppedShell = yield* orchestrator.getThreadShell(threadId);
      expect(stoppedShell?.pendingBackgroundTasks).toEqual([]);
      return;
    }
    const toolkit = yield* JobsToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(JobsHandlers.layer)),
    );
    const output = yield* toolkit
      .handle("job_run", { command: "echo done", memoryGb: 1.5, cpuCores: 3 })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result),
      );
    const jobs = yield* (yield* LocalJobRunner.LocalJobRunner).threadJobs(threadId);
    if (runtimeMode === "full-access") {
      expect(jobs).toMatchObject([
        {
          cwd: project,
          threadId,
          priority: scheduled ? "scheduled" : "interactive",
          profile: "small",
          memoryLimitBytes: 1536 * 1024 * 1024,
          cpuLimitPercent: 300,
        },
      ]);
      expect(output).toMatchObject({
        job: { jobId: jobs[0]?.id },
        message: expect.stringContaining("wakes this thread"),
      });
      const listOutput = yield* toolkit.handle("job", { action: "list" }).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result),
      );
      expect(listOutput).toMatchObject({
        queue: {
          maxConcurrentJobs: 1,
          memoryBudgetGb: expect.any(Number),
          cpuBudgetCores: expect.any(Number),
        },
      });
      const event = yield* (yield* OrchestratorV2).streamDomainEventsFrom(0).pipe(
        Stream.filter((e) => e.type === "message.updated" && e.payload.notification !== undefined),
        Stream.runHead,
      );
      expect(event).toMatchObject({
        value: {
          threadId,
          payload: {
            notification: {
              sourceRunId: runId,
              outcome: "completed",
              summary: "Job passed: echo done",
            },
          },
        },
      });
    } else {
      expect(jobs).toEqual([]);
      expect(output).toMatchObject({ code: "capability_denied" });
    }
  }).pipe(Effect.provide(Wake.layer.pipe(Layer.provideMerge(services))), Effect.scoped);
it.live("queues a command in the caller's project and wakes its thread", () => run("full-access"));
it.live("refuses an approval-gated thread before submission", () => run("approval-required"));
it.live("recognizes a scheduled prompt in a user-created thread", () =>
  run("full-access", { scheduled: true }),
);
it.live("force stop cancels jobs even after the owning run has ended", () =>
  run("full-access", { forceStop: true }),
);
