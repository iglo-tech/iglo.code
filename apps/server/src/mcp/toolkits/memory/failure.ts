import type { MemoryCliError } from "@t3tools/contracts/memory";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";

import type { MemoryServiceError } from "../../../memory/MemoryService.ts";
import { unavailable } from "../../threadAccess.ts";

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

/**
 * An MCP failure that returns only its encoded payload would reach the agent as a bare tag, so
 * every error without declared `message` and `action` fields becomes one that has them.
 */
export const memoryFailure = (
  error: MemoryServiceError | OrchestratorMcpFailure,
): OrchestratorMcpFailure | MemoryCliError => {
  switch (error._tag) {
    case "MemoryCliError":
    case "OrchestratorMcpFailure":
      return error;
    case "MemoryNotEnabled":
      return failure("capability_denied", error.message);
    case "MemoryBinaryNotFound":
      return failure(
        "provider_unavailable",
        `${error.message} Ask the user to install or update it in Settings → Memory.`,
      );
    case "MemoryCliIncompatible":
      return failure(
        "provider_unavailable",
        `${error.message} Ask the user to update it in Settings → Memory.`,
      );
    case "MemoryCliProcessError":
      return failure("orchestration_error", error.message);
    case "MemoryWorkspaceNotFound":
      return failure("thread_not_found", error.message);
    case "MemoryKeyUnavailable":
      return failure(
        "provider_unavailable",
        `${error.message} Ask the user to check the key in Settings → Memory, or unlock the secret vault.`,
      );
    case "ServerSettingsError":
      return unavailable();
  }
};
