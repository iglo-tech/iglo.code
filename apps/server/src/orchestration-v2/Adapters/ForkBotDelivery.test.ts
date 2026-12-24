import { ClaudeSettings } from "@t3tools/contracts/settings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../../provider/CodexDeveloperInstructions.ts";
import * as ClaudeAdapter from "./ClaudeAdapter.ts";
import * as CodexAdapter from "./CodexAdapter.ts";

const defaultClaudeSettings = Schema.decodeSync(ClaudeSettings)({});
const bot = (goal: string) => `<bot>\n${goal}\n</bot>`;

describe("bot instruction delivery to Claude", () => {
  const options = (botInstructions?: string) =>
    ClaudeAdapter.makeClaudeQueryOptions({
      modelSelection: {
        instanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
        model: "claude-sonnet-4-6",
      } satisfies ModelSelection,
      nativeThreadId: "bot-thread",
      resume: false,
      cwd: "/workspace",
      settings: defaultClaudeSettings,
      ...(botInstructions === undefined ? {} : { botInstructions }),
    });
  const append = (value: ReturnType<typeof options>) =>
    (value.systemPrompt as { readonly append?: string }).append ?? "";

  it("appends the bot instructions to the system prompt each session starts with", () => {
    assert.include(append(options(bot("BOT-BRIEF"))), bot("BOT-BRIEF"));
    assert.notInclude(append(options()), "<bot>");
  });
});

describe("bot instruction delivery to Codex", () => {
  const build = (botInstructions?: string) =>
    CodexAdapter.buildCodexTurnStartParams({
      nativeThreadId: "native-bot",
      codexInput: [{ type: "text", text: "test" }],
      runtimePolicy: {
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: "/work/app",
        ...(botInstructions === undefined ? {} : { botInstructions }),
      },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      hasT3Mcp: false,
    });

  it.effect(
    "sends the bot instructions as a fixed set of numbered entries on every turn, under Codex's cap",
    () =>
      Effect.gen(function* () {
        const rules = (count: number) =>
          Array.from({ length: count }, (_, line) => `Rule ${line}: stay in scope.`).join("\n");
        const entries = Object.entries((yield* build(bot(rules(300)))).additionalContext ?? {});
        const keys = entries.map(([key]) => key);
        assert.deepEqual(
          keys,
          keys.map((_, index) => `t3_code_bot_${String(index + 1).padStart(2, "0")}`),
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
        assert.strictEqual(filled.join("\n"), bot(rules(300)));

        // A shorter bot block keeps the same keys and blanks the ones it no longer fills.
        const shorter = Object.entries((yield* build(bot(rules(3)))).additionalContext ?? {});
        assert.deepEqual(
          shorter.map(([key]) => key),
          keys,
        );
        assert.strictEqual(shorter[0]![1].value, bot(rules(3)));
        assert.isTrue(shorter.slice(1).every(([, entry]) => entry.value === ""));
        assert.isUndefined((yield* build()).additionalContext);
      }),
  );
});
