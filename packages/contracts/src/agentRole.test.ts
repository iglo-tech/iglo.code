import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  OrchestratorMcpCreateThreadRequest,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpThreadListInput,
} from "./orchestratorMcp.ts";
import { ThreadMetadataMcpUpdateInput } from "./threadMetadataMcp.ts";

const decodeUpdate = Schema.decodeUnknownSync(ThreadMetadataMcpUpdateInput);
const decodeCreateThread = Schema.decodeUnknownSync(OrchestratorMcpCreateThreadRequest);
const decodeDelegateTask = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskInput);
const decodeThreadList = Schema.decodeUnknownSync(OrchestratorMcpThreadListInput);

describe("agent role MCP parameters", () => {
  it("binds, changes, and clears a role with set_role only", () => {
    assert.strictEqual(
      decodeUpdate({ action: "set_role", agentRole: "reviewer" }).agentRole,
      "reviewer",
    );
    assert.isNull(decodeUpdate({ action: "set_role", agentRole: null }).agentRole);
    assert.throws(() => decodeUpdate({ action: "set_role" }));
    assert.throws(() => decodeUpdate({ action: "regenerate_title", agentRole: "reviewer" }));
    assert.throws(() => decodeUpdate({ action: "set_role", agentRole: "../etc/passwd" }));
    assert.throws(() => decodeUpdate({ action: "set_role", agentRole: "Reviewer" }));
  });

  it("accepts a role when creating or delegating a thread, and as a list filter", () => {
    assert.strictEqual(
      decodeCreateThread({
        prompt: "Review the open pull requests.",
        agentRole: "reviewer",
      }).agentRole,
      "reviewer",
    );
    assert.strictEqual(
      decodeDelegateTask({
        task: "Review the open pull requests.",
        target: { providerInstanceId: "codex", model: "gpt-5.4" },
        agentRole: "reviewer",
      }).agentRole,
      "reviewer",
    );
    assert.strictEqual(decodeThreadList({ agentRole: "reviewer" }).agentRole, "reviewer");
  });
});
