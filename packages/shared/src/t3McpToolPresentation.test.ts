import { describe, expect, it } from "vite-plus/test";

import {
  T3_MCP_TOOL_NAMES,
  canonicalT3McpToolName,
  matchT3McpToolSuffix,
  resolveT3McpToolId,
  resolveT3McpSummaryAction,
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

  it("still resolves the prefixed names persisted transcripts hold", () => {
    for (const tool of T3_MCP_TOOL_NAMES) {
      for (const legacy of [`t3_${tool}`, `iglo-code_${tool}`, `iglo_code_${tool}`]) {
        for (const name of [
          legacy,
          `mcp__iglo-code__${legacy}`,
          `mcp__iglo_code__${legacy}`,
          `mcp__iglo-code-direct__${legacy}`,
          `iglo-code.${legacy}`,
          `iglo-code_${legacy}`,
          `iglo-code-thread_opencode2-adapter_${legacy}`,
        ]) {
          expect(resolveT3McpToolId(name), name).toBe(tool);
        }
        expect(resolveT3McpToolPresentation(`mcp__iglo-code__${legacy}`)).toEqual(
          resolveT3McpToolPresentation(tool),
        );
      }
    }
    expect(resolveT3McpToolId("mcp__another-server__thread_read")).toBeNull();
    expect(resolveT3McpToolId("mcp__another-server__t3_thread_read")).toBeNull();
    expect(resolveT3McpToolId("t3_not_a_tool")).toBeNull();
    expect(resolveT3McpToolId("iglo-code_not_a_tool")).toBeNull();
  });
});

describe("canonicalT3McpToolName and matchT3McpToolSuffix", () => {
  it("names a known tool under its current and legacy prefixed spellings", () => {
    for (const spelling of ["queue", "t3_queue", "iglo-code_queue", "iglo_code_queue"]) {
      expect(canonicalT3McpToolName(spelling), spelling).toBe("queue");
    }
    expect(canonicalT3McpToolName("iglo-code_not_a_tool")).toBeNull();
    expect(canonicalT3McpToolName("delegate_task")).toBe("delegate_task");
  });

  it("finds the longest tool a name ends with", () => {
    expect(matchT3McpToolSuffix("iglo-code_thread_send_attachments")).toBe(
      "thread_send_attachments",
    );
    expect(matchT3McpToolSuffix("server.t3_thread_send")).toBe("thread_send");
    expect(matchT3McpToolSuffix("xthread_send")).toBeNull();
    expect(matchT3McpToolSuffix("prefix_delegate_task")).toBe("delegate_task");
    expect(matchT3McpToolSuffix("prefix.delegate_task", "_")).toBeNull();
  });
});

describe("resolveT3McpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveT3McpSummaryAction("mcp__iglo-code__queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveT3McpSummaryAction("queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveT3McpSummaryAction("thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveT3McpSummaryAction("thread_configure", {})).toBe("thread-configuration");
    expect(
      resolveT3McpSummaryAction("thread_configure", {
        toolName: "thread_configure",
        args: { modelSelection: { provider: "codex", model: "gpt-5" } },
      }),
    ).toBe("thread-configure");
    expect(resolveT3McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveT3McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
