import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as ThreadDesktops from "../../../desktop/ThreadDesktops.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const DesktopToolkit = Toolkit.make(
  Tool.make("thread_desktop", {
    description:
      "Native Linux GUI tests in this full-access run. Start a private Wayland/XWayland desktop, then launch an app or run commands (e.g. wtype, swaymsg, grim) here with command, args and absolute cwd. Close when done. Preview streams this desktop. For web use preview_open.",
    parameters: ThreadDesktops.DesktopRequest,
    success: ThreadDesktops.DesktopResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      ThreadDesktops.ThreadDesktops,
      ThreadManagementService.ThreadManagementService,
      McpInvocationContext.McpInvocationContext,
    ],
  })
    .annotate(Tool.Destructive, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);
