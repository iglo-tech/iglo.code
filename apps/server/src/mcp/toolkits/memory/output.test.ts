import { describe, expect, it } from "vite-plus/test";

import {
  getResult,
  keySourceLabel,
  MEMORY_TOOL_RESULT_MAX_BYTES,
  prepareResult,
  searchResult,
} from "./output.ts";

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

const passage = (index: number) => ({
  passageId: `p${index}`,
  source: `.agent/knowledge/fact-${index}.md`,
  heading: `Fact ${index}`,
  startLine: 1,
  endLine: 40,
});

describe("memory tool results", () => {
  it("pass small results through untouched", () => {
    const output = {
      found: true,
      confidence: "high",
      stale: false,
      results: [{ ...passage(1), snippet: "Dev runs on port 4773.", metadata: { a: 1 } }],
    };
    expect(searchResult(output)).toEqual({
      found: true,
      confidence: "high",
      stale: false,
      results: [{ ...passage(1), snippet: "Dev runs on port 4773." }],
    });
  });

  it("cut snippets to fit 8 KB and keep every passage's citation", () => {
    const output = {
      found: true,
      stale: true,
      results: Array.from({ length: 8 }, (_, index) => ({
        ...passage(index),
        snippet: "ż".repeat(4_000),
      })),
    };
    const result = searchResult(output);
    expect(bytes(result)).toBeLessThanOrEqual(MEMORY_TOOL_RESULT_MAX_BYTES);
    expect(result.truncated).toBe(true);
    expect(result.results.map((entry) => entry.passageId)).toEqual(
      output.results.map((entry) => entry.passageId),
    );
    expect(result.results[0]?.snippet.endsWith("…")).toBe(true);
  });

  it("cut passage text the same way for memory_get", () => {
    const result = getResult({
      passages: Array.from({ length: 4 }, (_, index) => ({
        ...passage(index),
        text: "x".repeat(20_000),
      })),
    });
    expect(bytes(result)).toBeLessThanOrEqual(MEMORY_TOOL_RESULT_MAX_BYTES);
    expect(result.truncated).toBe(true);
    expect(result.passages).toHaveLength(4);
  });

  it("drop skipped documents past 8 KB from memory_prepare", () => {
    const skippedDocuments = Array.from({ length: 400 }, (_, index) => ({
      path: `.agent/knowledge/very-long-note-name-${index}.md`,
      reason: "frontmatter is invalid",
    }));
    const result = prepareResult({
      project: "iglo.code",
      documents: 10,
      chunks: 30,
      written: 2,
      removed: 0,
      skippedDocuments,
    });
    expect(bytes(result)).toBeLessThanOrEqual(MEMORY_TOOL_RESULT_MAX_BYTES);
    expect(result.truncated).toBe(true);
    expect(result.skippedDocuments.length).toBeGreaterThan(0);
  });

  it("name the CLI's key source for the agent", () => {
    expect(keySourceLabel("environment")).toBe("iglo.code settings");
    expect(keySourceLabel("saved")).toBe("cli credentials file");
    expect(keySourceLabel("legacy")).toBe("cli credentials file");
    expect(keySourceLabel("missing")).toBe("none");
    expect(keySourceLabel("invalid")).toBe("none");
  });
});
