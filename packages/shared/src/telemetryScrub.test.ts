import { describe, expect, it } from "@effect/vitest";
import { extractAppStackFrames, scrubModelId } from "./telemetryScrub.ts";

describe("scrubModelId", () => {
  it.each([
    ["openrouter/qwen/qwen3-coder", "openrouter/qwen/qwen3-coder"],
    ["acme-gpt@2026-01", "acme-gpt@2026-01"],
    ["/Users/sam/models/llama-3.gguf", "llama-3.gguf"],
    ["clients/acme/models/llama-3.gguf", "llama-3.gguf"],
    ["C:\\Users\\sam\\models\\phi.gguf", "phi.gguf"],
    ["https://sam:hunter2@models.acme.internal/v1", undefined],
    ["http://localhost:11434/llama3", undefined],
    ["my private model", undefined],
    ["sam@acme.com/model", undefined],
    ["proxy/sk-abcdefgh12345678", undefined],
    ["", undefined],
  ])("%s -> %s", (model, expected) => {
    expect(scrubModelId(model)).toBe(expected);
  });
});

describe("extractAppStackFrames", () => {
  it("keeps app frames with their line and drops everything else", () => {
    // A path the message quotes is not a frame, also on a line shaped like one: a tool can
    // print its own stack into the message.
    const message = [
      "cannot read /Users/sam/secret.txt",
      "could not open /home/test/project/apps/acme/src/accounts/quarterly.csv",
      "/home/test/project/apps/acme/src/accounts/quarterly.csv:12",
      "    at /home/test/project/apps/acme/src/accounts/quarterly.csv:12:3",
    ].join("\n");
    const stack = [
      `TypeError: ${message}`,
      "    at handler (/Users/sam/Code/t3code/apps/server/src/ws.ts:120:14)",
      "    at C:\\Users\\sam\\t3code\\packages\\shared\\src\\model.ts:8:2",
      "    at run (/Users/sam/Code/t3code/node_modules/effect/dist/Effect.js:10:1)",
      "    at main (/usr/lib/node_modules/t3/dist/bin.mjs:4411:9)",
      "    at render (https://app.t3.codes/assets/index-Ab12.js:1:9920)",
      "    at /Users/sam/notes/apps/../../etc/passwd:1:1",
    ].join("\n");
    const failure = (text: string) => Object.assign(new TypeError(message), { stack: text });
    const frames = stack.slice(stack.indexOf("    at handler"));
    // Safari and Firefox write only frames.
    expect(
      extractAppStackFrames(
        failure(frames.replace(/^\s+at .*\(|^\s+at /gmu, "run@").replaceAll(")", "")),
      ),
    ).toEqual(extractAppStackFrames(failure(stack)));
    // A header that does not hold the message cannot be told from frames.
    expect(extractAppStackFrames(failure(stack.replace("cannot read", "could not read")))).toEqual(
      [],
    );
    expect(extractAppStackFrames(failure(stack))).toEqual([
      "apps/server/src/ws.ts:120",
      "packages/shared/src/model.ts:8",
      "dist/bin.mjs:4411",
      "assets/index-Ab12.js:1",
    ]);
  });
});
