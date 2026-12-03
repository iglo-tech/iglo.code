import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ForkReadOnlyThread from "../../../orchestration-v2/ForkReadOnlyThread.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import { type ConsultProjectInput, ConsultToolkit } from "./tools.ts";

/** What the consulted agent receives. The read-only guarantee is the runtime policy, not this text. */
const consultationPrompt = (question: string): string =>
  [
    "An agent working in another project is consulting you about this project.",
    "This is a read-only consultation: you cannot edit files, run commands with side effects, start threads, or delegate.",
    "Start with the project's AGENTS.md or CLAUDE.md if it has one, then read the code and docs you need.",
    "Answer in at most 10 lines. Name files and paths for facts, and say what you are unsure of.",
    "",
    "Question:",
    question,
  ].join("\n");

const unavailable = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

/** Refuses a consultation that would loop back to an asking project or run too deep. */
const assertConsultationAllowed = Effect.fn("consult.assertConsultationAllowed")(function* (
  input: Pick<ConsultProjectInput, "projectId">,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  if (scope.thread === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "consult_project acts as the calling thread.",
    });
  }
  const maxDepth = yield* settings.getSettings.pipe(
    Effect.map((current) => current.agentDelegationMaxDepth),
    Effect.mapError(() => unavailable("Unable to read the delegation depth limit.")),
  );
  const caller = yield* threads
    .getThreadShell(scope.thread.threadId)
    .pipe(Effect.mapError(() => unavailable("Unable to read the calling thread.")));
  if (caller === null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: "The calling thread was not found.",
    });
  }
  const chain = yield* ForkReadOnlyThread.ancestorChain(
    caller,
    (threadId) => threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null)),
    maxDepth + 1,
  );
  const refusal = ForkReadOnlyThread.consultationRefusal(chain, input.projectId, maxDepth);
  if (refusal !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: ForkReadOnlyThread.consultationRefusalMessage(refusal),
    });
  }
});

export const layer = McpToolAccess.toLayer(ConsultToolkit, {
  consult_project: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      yield* assertConsultationAllowed(input);
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.delegateTask(scope, {
        task: consultationPrompt(input.question),
        ...(input.target === undefined ? {} : { target: input.target }),
        mode: input.mode ?? "wait",
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        ...(input.clientRequestId === undefined ? {} : { clientRequestId: input.clientRequestId }),
        isolation: "shared",
        runtimeMode: "approval-required",
        interactionMode: "default",
        consultation: { projectId: input.projectId },
      });
    }),
  ),
});
