import { assert, describe, it } from "@effect/vitest";

import {
  AGENT_ROLE_INSTRUCTIONS_MAX_BYTES,
  agentRoleContextEntries,
  splitAgentRoleInstructions,
} from "./agentRoleInstructions.ts";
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

  it("fit a capped role in the fixed entry set even when lines pack badly", () => {
    // Lines just over half the cap leave each entry about half full.
    const line = "x".repeat(2001);
    const text = Array.from(
      { length: Math.floor(AGENT_ROLE_INSTRUCTIONS_MAX_BYTES / 2002) },
      () => line,
    ).join("\n");
    const entries = agentRoleContextEntries(text, 4000);
    assert.strictEqual(entries.length, agentRoleContextEntries(role, 4000).length);
    assert.strictEqual(
      entries
        .map(([, value]) => value)
        .filter((value) => value !== "")
        .join("\n"),
      text,
    );
    assert.deepEqual(agentRoleContextEntries("", 4000), []);
  });
});
