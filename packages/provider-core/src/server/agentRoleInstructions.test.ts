import { assert, describe, it } from "@effect/vitest";

import { splitAgentRoleInstructions } from "./agentRoleInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

const role = '<agent_role name="reviewer">\nREVIEWER-GOAL\n</agent_role>';

describe("agent role runtime instructions", () => {
  it("come last, after the workspace folders, for every prompt-delivered provider", () => {
    const instructions = buildRuntimeInstructions({
      harness: "OpenCode",
      runtimePolicy: {
        cwd: "/work/app",
        workspace: {
          folders: [{ name: "api", path: "/work/api", isGitRepository: true }],
          extraRoots: ["/work/api"],
        },
        agentRoleInstructions: `  ${role}\n`,
      },
    });
    assert.isTrue(instructions.endsWith(`\n\n${role}`));
    assert.isBelow(instructions.indexOf("<workspace_folders>"), instructions.indexOf(role));
  });

  it("are absent for a thread without a role", () => {
    const instructions = buildRuntimeInstructions({
      harness: "OpenCode",
      runtimePolicy: { cwd: "/work/app" },
    });
    assert.notInclude(instructions, "<agent_role");
  });

  it("split under a byte cap without losing or reordering text", () => {
    const text = ["# Heading", "é".repeat(30), "x".repeat(70), "tail"].join("\n");
    const chunks = splitAgentRoleInstructions(text, 40);
    for (const chunk of chunks) assert.isAtMost(new TextEncoder().encode(chunk).length, 40);
    assert.strictEqual(chunks.join("").replaceAll("\n", ""), text.replaceAll("\n", ""));
    assert.deepEqual(splitAgentRoleInstructions("", 40), []);
    assert.deepEqual(splitAgentRoleInstructions(role, 4000), [role]);
  });
});
