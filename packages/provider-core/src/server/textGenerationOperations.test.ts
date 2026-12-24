import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { decodeJsonReply, fromRunner } from "./textGenerationOperations.ts";

const cleanupPromptSentBy = (options?: { readonly enforcesOutputSchema?: boolean }) => {
  let prompt = "";
  const textGeneration = fromRunner(
    "test",
    (request) => {
      prompt = request.prompt;
      return decodeJsonReply(request, "test", '{"transcription":"Hello world."}');
    },
    options,
  );
  return textGeneration
    .generateTranscriptionPostProcessing({
      cwd: "/",
      prompt: "Clean up the transcript.",
      modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
    })
    .pipe(
      Effect.map(() => prompt),
      Effect.runPromise,
    );
};

describe("generateTranscriptionPostProcessing", () => {
  it("asks prompt-only runners for the JSON reply they decode", async () => {
    expect(await cleanupPromptSentBy()).toContain(
      'Return only a JSON object with a single "transcription"',
    );
  });

  it("does not ask for JSON when the runner enforces the output schema", async () => {
    expect(await cleanupPromptSentBy({ enforcesOutputSchema: true })).toBe(
      "Clean up the transcript.",
    );
  });
});

it.each([
  ["", "empty-output"],
  ["{secret", "malformed-json"],
  ['{"secret":42}', "schema-entries"],
  ['{"entries":[{"section":"secret"}]}', "schema-section"],
  ['{"entries":[{"section":"goal","text":"secret","sources":[42]}]}', "schema-source"],
] as const)(
  "classifies checkpoint failures without echoing the reply (%s)",
  async (text, reason) => {
    const runner = fromRunner("test", (request) => decodeJsonReply(request, "test", text), {
      toolFreeCheckpoint: true,
    });
    const error = await runner.generateThreadCheckpoint!({
      cwd: "/",
      projectId: ProjectId.make("fixture"),
      prompt: "secret",
      modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
    }).pipe(Effect.flip, Effect.runPromise);
    expect(error.reason).toBe(reason);
    expect(JSON.stringify(error)).not.toContain("secret");
  },
);
