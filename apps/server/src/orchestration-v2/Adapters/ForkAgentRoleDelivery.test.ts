import { ClaudeSettings, type ModelSelection, ProviderInstanceId } from "@t3tools/contracts";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../../provider/CodexDeveloperInstructions.ts";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";
import * as CodexAdapterV2 from "./CodexAdapterV2.ts";

const defaultClaudeSettings = Schema.decodeSync(ClaudeSettings)({});
const role = (goal: string) => `<agent_role name="reviewer">\n${goal}\n</agent_role>`;

describe("agent role delivery to Claude", () => {
  const options = (agentRoleInstructions?: string) =>
    ClaudeAdapterV2.makeClaudeQueryOptions({
      modelSelection: {
        instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
        model: "claude-sonnet-4-6",
      } satisfies ModelSelection,
      nativeThreadId: "role-thread",
      resume: false,
      cwd: "/workspace",
      settings: defaultClaudeSettings,
      ...(agentRoleInstructions === undefined ? {} : { agentRoleInstructions }),
    });
  const append = (value: ReturnType<typeof options>) =>
    (value.systemPrompt as { readonly append?: string }).append ?? "";

  it("appends the role to the system prompt each session starts with", () => {
    assert.include(append(options(role("REVIEWER-GOAL"))), role("REVIEWER-GOAL"));
    assert.notInclude(append(options()), "<agent_role");
  });
});

describe("agent role delivery to Codex", () => {
  const build = (agentRoleInstructions?: string) =>
    CodexAdapterV2.buildCodexTurnStartParams({
      nativeThreadId: "native-role",
      codexInput: [{ type: "text", text: "test" }],
      runtimePolicy: {
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: "/work/app",
        ...(agentRoleInstructions === undefined ? {} : { agentRoleInstructions }),
      },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      hasT3Mcp: false,
    });

  it.effect(
    "sends the role as a fixed set of numbered entries on every turn, under Codex's cap",
    () =>
      Effect.gen(function* () {
        const rules = (count: number) =>
          Array.from({ length: count }, (_, line) => `Rule ${line}: stay in scope.`).join("\n");
        const entries = Object.entries((yield* build(role(rules(300)))).additionalContext ?? {});
        const keys = entries.map(([key]) => key);
        assert.deepEqual(
          keys,
          keys.map((_, index) => `t3_code_agent_role_${String(index + 1).padStart(2, "0")}`),
        );
        for (const [, entry] of entries) {
          assert.strictEqual(entry.kind, "application");
          assert.isAtMost(
            new TextEncoder().encode(entry.value).length,
            CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
          );
        }
        const filled = entries.map(([, entry]) => entry.value).filter((value) => value !== "");
        assert.isAbove(filled.length, 1);
        assert.strictEqual(filled.join("\n"), role(rules(300)));

        // A shorter role keeps the same keys and blanks the ones it no longer fills.
        const shorter = Object.entries((yield* build(role(rules(3)))).additionalContext ?? {});
        assert.deepEqual(
          shorter.map(([key]) => key),
          keys,
        );
        assert.strictEqual(shorter[0]![1].value, role(rules(3)));
        assert.isTrue(shorter.slice(1).every(([, entry]) => entry.value === ""));
        assert.isUndefined((yield* build()).additionalContext);
      }),
  );
});
