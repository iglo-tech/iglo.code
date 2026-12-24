import { clampedPositiveInt, OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { MemoryError } from "@t3tools/contracts/memory";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as MemoryService from "../../../memory/MemoryService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const MEMORY_GET_MAX_PASSAGES = 4;

const Location = {
  passageId: Schema.String,
  source: Schema.String,
  heading: Schema.String,
  startLine: Schema.Number,
  endLine: Schema.Number,
};

const MemoryKeySourceLabel = Schema.Literals([
  "iglo.code settings",
  "cli credentials file",
  "none",
]);

const shared = {
  failure: Schema.Union([OrchestratorMcpFailure, MemoryError]),
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    MemoryService.MemoryService,
    // memory_prepare checks its caller as every tool that acts as the thread does.
    ThreadManagementService.ThreadManagementService,
  ],
};

const MemorySearchTool = Tool.make("memory_search", {
  ...shared,
  description:
    "Search this project's notes for a fact. Returns cited passages; open the file before relying on one.",
  parameters: Schema.Struct({
    query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
    path: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(500)).annotate({
        description: "Only notes under this path.",
      }),
    ),
    limit: Schema.optionalKey(clampedPositiveInt(8).annotate({ description: "Max 8." })),
  }),
  success: Schema.Struct({
    found: Schema.Boolean,
    reason: Schema.optionalKey(Schema.String),
    confidence: Schema.optionalKey(Schema.String),
    stale: Schema.Boolean,
    results: Schema.Array(Schema.Struct({ ...Location, snippet: Schema.String })),
    truncated: Schema.optionalKey(Schema.Boolean),
  }),
})
  .annotate(Tool.Title, "Search project memory")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessMemory);

const MemoryGetTool = Tool.make("memory_get", {
  ...shared,
  description: "Read whole passages by the `passageId`s memory_search returned.",
  parameters: Schema.Struct({
    passageIds: Schema.Array(Schema.String.check(Schema.isMaxLength(200))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(MEMORY_GET_MAX_PASSAGES),
    ),
  }),
  success: Schema.Struct({
    passages: Schema.Array(Schema.Struct({ ...Location, text: Schema.String })),
    truncated: Schema.optionalKey(Schema.Boolean),
  }),
})
  .annotate(Tool.Title, "Read memory passages")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessMemory);

const MemoryStatusTool = Tool.make("memory_status", {
  ...shared,
  description: "Report this project's memory: CLI version, key source, index, and staleness.",
  success: Schema.Struct({
    enabled: Schema.Literal(true),
    version: Schema.NullOr(Schema.String),
    keySource: MemoryKeySourceLabel,
    documents: Schema.Number,
    chunks: Schema.Number,
    index: Schema.Struct({ vectors: Schema.Number, unembedded: Schema.Number }),
    stale: Schema.Boolean,
  }),
})
  .annotate(Tool.Title, "Check project memory")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessMemory);

const MemoryPrepareTool = Tool.make("memory_prepare", {
  ...shared,
  description:
    "Embed new or changed notes into `.agent/memory-vectors/`. Commit those files with the notes.",
  success: Schema.Struct({
    documents: Schema.Number,
    chunks: Schema.Number,
    written: Schema.Number,
    removed: Schema.Number,
    skippedDocuments: Schema.Array(Schema.Unknown),
    truncated: Schema.optionalKey(Schema.Boolean),
  }),
})
  .annotate(Tool.Title, "Prepare project memory")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessMemory);

export const MemoryToolkit = Toolkit.make(
  MemorySearchTool,
  MemoryGetTool,
  MemoryStatusTool,
  MemoryPrepareTool,
);
