import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadUsageReport } from "@t3tools/contracts/threadUsage";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ThreadUsageService from "../../../usage/ThreadUsageService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as UsageHandlers from "./handlers.ts";
import { UsageToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:usage");
const threadId = ThreadId.make("thread:usage");
const projectId = ProjectId.make("project:usage");

const report: ThreadUsageReport = {
  threadId,
  title: "Topic",
  archived: false,
  lastTurnAt: null,
  totals: {
    turns: 0,
    turnsWithTokens: 0,
    inputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
  },
  latestContext: null,
  growth: {
    ratio: null,
    baselineMedianTokens: null,
    recentMedianTokens: null,
    measuredTurns: 0,
    withinTarget: null,
  },
  series: [],
  omittedTurns: 0,
};

const call = (
  params: { readonly threadId?: ThreadId; readonly projectId?: ProjectId },
  capabilities: ReadonlySet<McpInvocationContext.McpCapability> = new Set(["orchestration"]),
) =>
  Effect.gen(function* () {
    const toolkit = yield* UsageToolkit;
    return yield* toolkit.handle("thread_usage", params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
    );
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(UsageHandlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId,
              requestNamespace: "provider:usage",
              thread: {
                threadId,
                providerSessionId: "provider:usage",
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
              client: undefined,
              capabilities,
              issuedAt: 0,
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (id) =>
                Effect.succeed(id === threadId ? liveThreadShell(threadId) : null),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: (id) =>
                Effect.succeed(id === projectId ? Option.some({ id } as Project) : Option.none()),
            }),
            Layer.mock(ThreadUsageService.ThreadUsageService)({
              threadUsage: ({ threadId: id, turnLimit }) =>
                Effect.succeed(
                  id === threadId
                    ? Option.some({ ...report, omittedTurns: turnLimit })
                    : Option.none(),
                ),
              projectUsage: ({ sort, limit }) =>
                Effect.succeed({
                  projectId,
                  totalThreads: limit,
                  totals: report.totals,
                  threads: [{ ...report, title: sort }],
                }),
            }),
          ),
        ),
      ),
    ),
  );

it.effect("reports the calling thread by default and a project's threads by id", () =>
  Effect.gen(function* () {
    expect(yield* call({})).toMatchObject({
      thread: { threadId, omittedTurns: 20, link: expect.stringContaining("Topic") },
    });
    expect(yield* call({ projectId })).toMatchObject({
      project: {
        totalThreads: 20,
        threads: [{ title: "recent", link: expect.stringContaining("recent") }],
      },
    });
  }),
);

it.effect("refuses unknown targets, mixed targets and credentials without thread access", () =>
  Effect.gen(function* () {
    expect(yield* call({ threadId, projectId })).toMatchObject({ code: "invalid_request" });
    expect(yield* call({ projectId: ProjectId.make("project:missing") })).toMatchObject({
      code: "invalid_request",
    });
    expect(yield* call({ threadId: ThreadId.make("thread:missing") })).toMatchObject({
      code: "thread_not_found",
    });
    expect(yield* call({}, new Set())).toMatchObject({ code: "capability_denied" });
  }),
);
