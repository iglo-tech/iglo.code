import { describe, expect, it } from "vite-plus/test";

import {
  T3_MCP_TOOL_NAMES,
  canonicalT3McpToolName,
  matchT3McpToolSuffix,
  resolveT3McpToolId,
  resolveT3McpSummaryAction,
  resolveT3McpToolDefinition,
  resolveT3McpToolPresentation,
} from "./t3McpToolPresentation.ts";

describe("resolveT3McpToolPresentation", () => {
  it("recognizes every T3 tool across provider prefixes and completion suffixes", () => {
    for (const tool of T3_MCP_TOOL_NAMES) {
      const presentation = resolveT3McpToolPresentation(tool);
      for (const prefix of [
        "mcp__iglo-code__",
        "mcp__iglo_code__",
        "mcp__iglocode__",
        "Iglo-code.",
        "iglocode.",
        "iglo-code-direct.",
        "mcp__iglo_code_direct__",
        "iglo_code/",
        "iglocode:",
        "mcp_iglo-code_",
        "Iglo Code ",
        "iglo-code · ",
      ]) {
        expect(resolveT3McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveT3McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });

  it("resolves a tool whose own name starts with the server prefix", () => {
    for (const name of [
      "iglo-code_thread_read",
      "mcp__iglo-code__iglo-code_thread_read",
      "iglo-code_iglo-code_thread_read",
      "mcp__iglo-code-direct__iglo-code_thread_read",
      "iglo-code.iglo-code_thread_read",
      "iglo_code_thread_read",
      "mcp__iglo_code__iglo_code_thread_read",
      "iglo_code_iglo_code_thread_read",
      "iglo-code-thread_opencode2-adapter_iglo-code_thread_read",
    ]) {
      expect(resolveT3McpToolId(name), name).toBe("iglo-code_thread_read");
    }
    expect(resolveT3McpToolId("mcp__another-server__iglo-code_thread_read")).toBeNull();
    expect(resolveT3McpToolId("thread_read")).toBeNull();
    expect(resolveT3McpToolId("iglo-code_not_a_tool")).toBeNull();
  });

  it("still resolves the `t3_` names persisted transcripts hold", () => {
    for (const tool of T3_MCP_TOOL_NAMES) {
      if (!tool.startsWith("iglo-code_")) continue;
      const legacy = `t3_${tool.slice("iglo-code_".length)}`;
      for (const name of [
        legacy,
        `mcp__iglo-code__${legacy}`,
        `iglo-code_${legacy}`,
        `iglo-code.${legacy}`,
        `iglo-code-thread_opencode2-adapter_${legacy}`,
      ]) {
        expect(resolveT3McpToolId(name), name).toBe(tool);
      }
      expect(resolveT3McpToolPresentation(`mcp__iglo-code__${legacy}`)).toEqual(
        resolveT3McpToolPresentation(tool),
      );
    }
    expect(resolveT3McpToolId("t3_not_a_tool")).toBeNull();
    expect(resolveT3McpToolId("mcp__another-server__t3_thread_read")).toBeNull();
  });

  it("matches OpenCode 2's per-thread server names, whose thread ids hold underscores", () => {
    expect(
      resolveT3McpToolPresentation("iglo-code-thread_opencode2-adapter_delegate_task")?.displayName,
    ).toBe("Delegate a child task");
    expect(
      resolveT3McpToolPresentation("iglo-code-thread_opencode2-adapter_not_a_tool"),
    ).toBeNull();
  });
});

describe("canonicalT3McpToolName and matchT3McpToolSuffix", () => {
  it("names a known tool under its current, legacy and underscore spellings", () => {
    for (const spelling of ["iglo-code_queue", "t3_queue", "iglo_code_queue"]) {
      expect(canonicalT3McpToolName(spelling), spelling).toBe("iglo-code_queue");
    }
    expect(canonicalT3McpToolName("queue")).toBeNull();
    expect(canonicalT3McpToolName("delegate_task")).toBe("delegate_task");
  });

  it("finds the longest tool a name ends with", () => {
    expect(matchT3McpToolSuffix("iglo-code_thread_send_attachments")).toBe(
      "iglo-code_thread_send_attachments",
    );
    expect(matchT3McpToolSuffix("server.t3_thread_send")).toBe("iglo-code_thread_send");
    expect(matchT3McpToolSuffix("xiglo-code_thread_send")).toBeNull();
    expect(matchT3McpToolSuffix("prefix_delegate_task")).toBe("delegate_task");
    expect(matchT3McpToolSuffix("prefix.delegate_task", "_")).toBeNull();
  });
});

describe("resolveT3McpToolDefinition", () => {
  it("labels an action tool call as the action it ran", () => {
    expect(
      resolveT3McpToolDefinition("mcp__iglo-code__preview_act", { action: "type" })?.labels,
    ).toEqual(resolveT3McpToolDefinition("preview_type")?.labels);
    expect(
      resolveT3McpToolDefinition("iglo-code_thread_transfer", { action: "fork" })?.displayName,
    ).toBe(resolveT3McpToolDefinition("iglo-code_thread_fork")?.displayName);
    expect(resolveT3McpToolDefinition("preview_act", { action: "unknown" })?.labels[2]).toBe(
      "Used",
    );
    expect(
      resolveT3McpToolDefinition("mcp__iglo-code__t3_thread_transfer", { action: "fork" })
        ?.displayName,
    ).toBe(resolveT3McpToolDefinition("iglo-code_thread_fork")?.displayName);
  });
});

describe("resolveT3McpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveT3McpSummaryAction("mcp__iglo-code__iglo-code_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveT3McpSummaryAction("iglo-code_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveT3McpSummaryAction("iglo-code_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveT3McpSummaryAction("iglo-code_thread_configure", {})).toBe(
      "thread-configuration",
    );
    expect(resolveT3McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveT3McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
