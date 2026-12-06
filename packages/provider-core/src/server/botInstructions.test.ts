import { assert, describe, it } from "@effect/vitest";

import {
  BOT_INSTRUCTIONS_MAX_BYTES,
  botContextEntries,
  splitBotInstructions,
} from "./botInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

const bot = "<bot>\nBOT-BRIEF\n</bot>";

describe("bot runtime instructions", () => {
  it("come last, after the workspace folders, for every prompt-delivered provider", () => {
    const instructions = buildRuntimeInstructions({
      harness: "OpenCode",
      runtimePolicy: {
        cwd: "/work/app",
        workspace: {
          folders: [{ name: "api", path: "/work/api", isGitRepository: true }],
          extraRoots: ["/work/api"],
        },
        botInstructions: `  ${bot}\n`,
      },
    });
    assert.isTrue(instructions.endsWith(`\n\n${bot}`));
    assert.isBelow(instructions.indexOf("<workspace_folders>"), instructions.indexOf(bot));
  });

  it("are absent for a thread that is not a bot", () => {
    const instructions = buildRuntimeInstructions({
      harness: "OpenCode",
      runtimePolicy: { cwd: "/work/app" },
    });
    assert.notInclude(instructions, "<bot>");
  });

  it("split under a byte cap without losing or reordering text", () => {
    const text = ["# Heading", "é".repeat(30), "x".repeat(70), "tail"].join("\n");
    const chunks = splitBotInstructions(text, 40);
    for (const chunk of chunks) assert.isAtMost(new TextEncoder().encode(chunk).length, 40);
    assert.strictEqual(chunks.join("").replaceAll("\n", ""), text.replaceAll("\n", ""));
    assert.deepEqual(splitBotInstructions("", 40), []);
    assert.deepEqual(splitBotInstructions(bot, 4000), [bot]);
  });

  it("fit capped bot instructions in the fixed entry set even when lines pack badly", () => {
    // Lines just over half the cap leave each entry about half full.
    const line = "x".repeat(2001);
    const text = Array.from(
      { length: Math.floor(BOT_INSTRUCTIONS_MAX_BYTES / 2002) },
      () => line,
    ).join("\n");
    const entries = botContextEntries(text, 4000);
    assert.strictEqual(entries.length, botContextEntries(bot, 4000).length);
    assert.strictEqual(
      entries
        .map(([, value]) => value)
        .filter((value) => value !== "")
        .join("\n"),
      text,
    );
    assert.deepEqual(botContextEntries("", 4000), []);
  });
});
