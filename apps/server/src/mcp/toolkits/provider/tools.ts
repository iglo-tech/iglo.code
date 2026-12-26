import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { PositiveInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ProviderMcpFleetResult,
  ProviderMcpInstallResult,
  ProviderMcpSignInResult,
  ProviderMcpStatusResult,
} from "@t3tools/contracts/providerMcp";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ServerSettings from "../../../serverSettings.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as ProviderAuthService from "../../../provider/ProviderAuthService.ts";
import * as ProviderInstallation from "../../../provider/providerInstallation.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProviderMaintenanceRunner from "../../../provider/providerMaintenanceRunner.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const WaitMs = PositiveInt.annotate({
  description: "Wait up to this long; 30000 default, 45000 max.",
});

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProviderRegistry.ProviderRegistry,
    ProviderInstanceRegistry.ProviderInstanceRegistry,
  ],
};

const ProviderStatusTool = Tool.make("provider_status", {
  ...shared,
  description:
    "Provider instances: the device CLI each runs (`executablePath`, version), sign-in, and `next` step. `instanceId` adds install progress. `recheck` probes again, e.g. after sign-in or a manual install.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    instanceId: Schema.optional(ProviderInstanceId),
    recheck: Schema.optional(Schema.Boolean),
  }),
  success: ProviderMcpStatusResult,
  dependencies: [...shared.dependencies, ProviderInstallation.ProviderInstallation],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ProviderInstallTool = Tool.make("provider_install", {
  ...shared,
  description:
    "Install, update, or cancel a provider's CLI, or enable or disable the provider, only when the user asks. Install runs the vendor's own installer on this device and update its own update path (npm, Homebrew, mise, or the CLI's updater); the result shows the command and its output. Waits for the result; on `done: false` call again with `install.operationId`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    instanceId: ProviderInstanceId,
    action: Schema.Literals(["install", "update", "cancel", "enable", "disable"]),
    operationId: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(128)).annotate({
        description: "Keep waiting on this install; never starts another.",
      }),
    ),
    timeoutMs: Schema.optional(WaitMs),
  }),
  success: ProviderMcpInstallResult,
  dependencies: [
    ...shared.dependencies,
    ProviderInstallation.ProviderInstallation,
    ProviderMaintenanceRunner.ProviderMaintenanceRunner,
    ServerSettings.ServerSettingsService,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ProviderSignInTool = Tool.make("provider_sign_in", {
  ...shared,
  description:
    "Sign a provider in or out, only when the user asks; this stops that provider's running threads. `start` returns `url` (and `userCode`) for the user to open. Then `status` until done; pass `callbackUrl` or `code` the user gives back. Never ask for passwords or API keys; those go in Settings.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    instanceId: ProviderInstanceId,
    action: Schema.Literals(["start", "status", "cancel", "sign_out"]),
    methodId: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(128)).annotate({
        description: "From `methods`; start only.",
      }),
    ),
    callbackUrl: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)).annotate({
        description: "Address the sign-in page redirected to.",
      }),
    ),
    code: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)).annotate({
        description: "Code the sign-in page showed.",
      }),
    ),
    timeoutMs: Schema.optional(WaitMs),
  }),
  success: ProviderMcpSignInResult,
  dependencies: [...shared.dependencies, ProviderAuthService.ProviderAuthService],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ProviderFleetTool = Tool.make("provider_fleet", {
  ...shared,
  description:
    "Providers on this and every linked environment: the device CLI each runs (path, version) and sign-in. Shows what still needs an install or a sign-in where. `recheck` probes each first.",
  parameters: Schema.Struct({ recheck: Schema.optional(Schema.Boolean) }),
  success: ProviderMcpFleetResult,
  dependencies: [...shared.dependencies, PeerLinks.PeerLinks, PeerForwarding.PeerForwarding],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const ProviderToolkit = Toolkit.make(
  ProviderFleetTool,
  ProviderStatusTool,
  ProviderInstallTool,
  ProviderSignInTool,
);
