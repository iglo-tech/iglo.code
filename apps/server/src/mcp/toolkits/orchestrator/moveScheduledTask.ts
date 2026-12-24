import {
  OrchestratorMcpFailure,
  type OrchestratorMcpMoveScheduledTaskInput,
  type OrchestratorMcpScheduleTaskInput,
} from "@t3tools/contracts/orchestratorMcp";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import { OrchestratorToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const moveScheduledTask = Effect.fn("Mcp.moveScheduledTask")(function* ({
  sourceEnvironmentId: source,
  destinationEnvironmentId: destination,
  destinationProjectId,
  scheduledTaskId,
}: OrchestratorMcpMoveScheduledTaskInput) {
  if (source === destination) return yield* invalid("Choose a different destination environment.");
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const service = yield* OrchestratorMcpService.OrchestratorMcpService;
  const peers = yield* PeerForwarding.PeerForwarding;
  const tools = OrchestratorToolkit.tools;
  const localSource = scope.environmentId === source;
  const localDestination = scope.environmentId === destination;
  const { tasks } = yield* localSource
    ? service.listScheduledTasks(scope, { scheduledTaskId })
    : peers.call(scope, tools.list_scheduled_tasks, source, { scheduledTaskId });
  const task = tasks.find((item) => item.scheduledTaskId === scheduledTaskId);
  if (!task) return yield* invalid("Scheduled task not found on the source machine.");
  if (!task.moveSettings || !task.prompt || !task.modelSelection)
    return yield* invalid("Update the source machine before moving this task.");
  if (task.moveSettings.hasGateScript || task.schedule.type === "webhook")
    return yield* invalid(
      "Move this task in Settings to review its gate script or webhook credentials.",
    );
  if (task.lastRunStatus === "running" || task.lastRunQueued)
    return yield* invalid("Wait for the current delivery to finish.");
  const input: OrchestratorMcpScheduleTaskInput = {
    projectId: destinationProjectId,
    prompt: task.prompt,
    title: task.title,
    schedule: task.schedule,
    // An omitted options field inherits the calling thread's settings on the same model.
    modelSelection: { ...task.modelSelection, options: task.modelSelection.options ?? [] },
    runModes: task.moveSettings.runModes,
    sendMode: task.moveSettings.sendMode,
    bindToCurrentThread: false,
    enabled: false,
  };
  const staged = yield* localDestination
    ? service.scheduleTask(scope, input)
    : peers.call(scope, tools.schedule_task, destination, input);
  const id = staged.scheduledTaskId;
  if (
    staged.enabled ||
    !staged.moveSettings ||
    staged.blockedByPolicy ||
    staged.projectId !== destinationProjectId ||
    staged.boundThreadId !== null ||
    staged.moveSettings.sendMode !== task.moveSettings.sendMode ||
    !staged.modelSelection ||
    !modelSelectionsEqual(staged.modelSelection, task.modelSelection) ||
    staged.moveSettings.runModes.runtimeMode !== task.moveSettings.runModes.runtimeMode ||
    staged.moveSettings.runModes.interactionMode !== task.moveSettings.runModes.interactionMode ||
    staged.moveSettings.runModes.threadMode !== task.moveSettings.runModes.threadMode
  ) {
    return yield* invalid(
      `Destination could not confirm the paused task ${id}. Check it before retrying. Source unchanged.`,
    );
  }
  // An interrupted delete may have committed. Keep the paused copy until the source is checked.
  const remove = { scheduledTaskId, expectedUpdatedAt: task.moveSettings.updatedAt };
  const removed = yield* (
    localSource
      ? service.deleteScheduledTask(scope, remove)
      : peers.call(scope, tools.delete_scheduled_task, source, remove)
  ).pipe(
    Effect.mapError((error) =>
      invalid(
        `Check the source before enabling destination task ${id}, which is paused. ${error.message}`,
      ),
    ),
  );
  if (!removed.deleted || removed.scheduledTaskId !== scheduledTaskId) {
    return yield* invalid(
      `Source deletion unconfirmed. Check the source before enabling destination task ${id}.`,
    );
  }
  if (!task.enabled) return staged;
  const enable = { scheduledTaskId: id, enabled: true };
  return yield* (
    localDestination
      ? service.updateScheduledTask(scope, enable)
      : peers.call(scope, tools.schedule_task, destination, enable)
  ).pipe(
    Effect.mapError((error) =>
      invalid(
        `Source removed. Check and enable destination task ${id} with schedule_task. ${error.message}`,
      ),
    ),
  );
});
