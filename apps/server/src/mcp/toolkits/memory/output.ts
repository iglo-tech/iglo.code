import type {
  MemoryGetOutput,
  MemoryPrepareOutput,
  MemorySearchOutput,
} from "../../../memory/MemoryService.ts";

/** Agents read every byte of a tool result; past this, passages lose text rather than spill. */
export const MEMORY_TOOL_RESULT_MAX_BYTES = 8 * 1024;

const encoder = new TextEncoder();
const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

const cut = (text: string, maxCodePoints: number) => {
  const codePoints = Array.from(text);
  return codePoints.length <= maxCodePoints
    ? text
    : `${codePoints.slice(0, maxCodePoints).join("")}…`;
};

/**
 * Fits `items` within the byte budget by cutting each one's `field` to the longest common length
 * that fits, then by dropping items from the end when even empty text is too much.
 */
const fitText = <Item extends Record<Field, string>, Field extends keyof Item, Out>(
  items: ReadonlyArray<Item>,
  field: Field,
  build: (items: ReadonlyArray<Item>, truncated: boolean) => Out,
): Out => {
  const whole = build(items, false);
  if (jsonBytes(whole) <= MEMORY_TOOL_RESULT_MAX_BYTES) return whole;
  const withLength = (kept: ReadonlyArray<Item>, length: number) =>
    build(
      kept.map((item) => ({ ...item, [field]: cut(item[field], length) })),
      true,
    );
  for (let count = items.length; count >= 0; count -= 1) {
    const kept = items.slice(0, count);
    if (jsonBytes(withLength(kept, 0)) > MEMORY_TOOL_RESULT_MAX_BYTES) continue;
    let low = 0;
    let high = Math.max(0, ...kept.map((item) => Array.from(item[field]).length));
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (jsonBytes(withLength(kept, middle)) <= MEMORY_TOOL_RESULT_MAX_BYTES) low = middle;
      else high = middle - 1;
    }
    return withLength(kept, low);
  }
  return build([], true);
};

const location = (
  passage: Pick<
    MemoryGetOutput["passages"][number],
    "passageId" | "source" | "heading" | "startLine" | "endLine"
  >,
) => ({
  passageId: passage.passageId,
  source: passage.source,
  heading: passage.heading,
  startLine: passage.startLine,
  endLine: passage.endLine,
});

export const searchResult = (output: MemorySearchOutput) =>
  fitText(
    output.results.map((result) => ({ ...location(result), snippet: result.snippet })),
    "snippet",
    (results, truncated) => ({
      found: output.found,
      ...(output.reason === undefined ? {} : { reason: output.reason }),
      ...(output.confidence === undefined ? {} : { confidence: output.confidence }),
      stale: output.stale,
      results,
      ...(truncated ? { truncated } : {}),
    }),
  );

export const getResult = (output: MemoryGetOutput) =>
  fitText(
    output.passages.map((passage) => ({ ...location(passage), text: passage.text })),
    "text",
    (passages, truncated) => ({ passages, ...(truncated ? { truncated } : {}) }),
  );

export const prepareResult = (output: MemoryPrepareOutput) => {
  const build = (skippedDocuments: ReadonlyArray<unknown>, truncated: boolean) => ({
    documents: output.documents,
    chunks: output.chunks,
    written: output.written,
    removed: output.removed,
    skippedDocuments,
    ...(truncated ? { truncated } : {}),
  });
  const total = output.skippedDocuments.length;
  let kept = total;
  while (
    kept > 0 &&
    jsonBytes(build(output.skippedDocuments.slice(0, kept), kept < total)) >
      MEMORY_TOOL_RESULT_MAX_BYTES
  ) {
    kept -= 1;
  }
  return build(output.skippedDocuments.slice(0, kept), kept < total);
};

/**
 * Where the key memory uses comes from, named for an agent that cannot see iglo.code's settings.
 * Status runs without iglo.code's key, so the CLI's `credentials.source` only speaks for its own file.
 */
export const keySourceLabel = (
  settingsKeySource: "own" | "cloudSpeech" | "none",
  cliSource: string,
) =>
  settingsKeySource !== "none"
    ? ("iglo.code settings" as const)
    : cliSource === "saved" || cliSource === "legacy"
      ? ("cli credentials file" as const)
      : ("none" as const);
