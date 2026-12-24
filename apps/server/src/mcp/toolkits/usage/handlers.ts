import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  THREAD_USAGE_DEFAULT_THREAD_LIMIT,
  THREAD_USAGE_DEFAULT_TURN_LIMIT,
  type ThreadUsageSummary,
} from "@t3tools/contracts/threadUsage";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProjectService from "../../../project/ProjectService.ts";
import * as ThreadUsageService from "../../../usage/ThreadUsageService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, threadNotFound, unavailable } from "../../threadAccess.ts";
import { UsageToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const layer = McpToolAccess.toLayer(UsageToolkit, {
  thread_usage: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const { scope, threads, caller } = yield* readCaller();
      const usage = yield* ThreadUsageService.ThreadUsageService;
      const linked = <Summary extends ThreadUsageSummary>(summary: Summary) => ({
        ...summary,
        link: formatThreadLink(
          { environmentId: scope.environmentId, threadId: summary.threadId },
          summary.title,
        ),
      });
      if (input.projectId !== undefined) {
        if (input.threadId !== undefined) {
          return yield* invalid("Pass threadId or projectId, not both.");
        }
        const projects = yield* ProjectService.ProjectService;
        const project = yield* projects.getById(input.projectId).pipe(Effect.mapError(unavailable));
        if (Option.isNone(project)) {
          return yield* invalid(`Project ${input.projectId} was not found.`);
        }
        const report = yield* usage
          .projectUsage({
            projectId: input.projectId,
            sort: input.sort ?? "recent",
            limit: input.limit ?? THREAD_USAGE_DEFAULT_THREAD_LIMIT,
          })
          .pipe(Effect.mapError(unavailable));
        return { project: { ...report, threads: report.threads.map(linked) } };
      }
      const threadId = input.threadId ?? caller?.id;
      if (threadId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "target_required",
          message: "Pass threadId or projectId: this MCP client is not running inside a T3 thread.",
        });
      }
      const report = yield* usage
        .threadUsage({ threadId, turnLimit: input.turnLimit ?? THREAD_USAGE_DEFAULT_TURN_LIMIT })
        .pipe(Effect.mapError(unavailable));
      if (Option.isNone(report)) {
        return yield* threadNotFound(threads, scope, threadId, "The thread was not found.");
      }
      return { thread: linked(report.value) };
    }),
  ),
});
