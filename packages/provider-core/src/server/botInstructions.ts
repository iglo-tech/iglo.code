import type { ProviderAdapterV2RuntimePolicy } from "./ProviderAdapter.ts";

/** iglo.code fork: a bot thread's instructions, or "" for any other thread. */
export function botRuntimeInstructions(
  runtimePolicy: Pick<ProviderAdapterV2RuntimePolicy, "botInstructions"> | undefined,
): string {
  return runtimePolicy?.botInstructions?.trim() ?? "";
}

/** Bot instructions, which Codex and Muse carry on every turn, stay under this. */
export const BOT_INSTRUCTIONS_MAX_BYTES = 16 * 1024;

const textEncoder = new TextEncoder();

/**
 * Entries for a harness that keeps context entries by key (Codex): always the same key set, so a
 * shorter text blanks the entries it no longer fills instead of leaving their old text behind.
 */
export function botContextEntries(
  text: string,
  maxBytes: number,
): ReadonlyArray<readonly [key: string, value: string]> {
  const chunks = splitBotInstructions(text, maxBytes);
  if (chunks.length === 0) return [];
  // Each two consecutive chunks hold more than maxBytes, which bounds the count under the cap.
  const count = Math.max(chunks.length, Math.ceil((2 * BOT_INSTRUCTIONS_MAX_BYTES) / maxBytes) + 1);
  return Array.from({ length: count }, (_, index) => [
    `t3_code_bot_${String(index + 1).padStart(2, "0")}`,
    chunks[index] ?? "",
  ]);
}

/**
 * Splits the bot block into pieces of at most `maxBytes` UTF-8 bytes, on line breaks where it
 * can, for harnesses that cap each context entry (Codex truncates entries over 4,000 bytes).
 */
export function splitBotInstructions(text: string, maxBytes: number): ReadonlyArray<string> {
  if (text === "") return [];
  const chunks: Array<string> = [];
  let current = "";
  const push = () => {
    if (current !== "") chunks.push(current);
    current = "";
  };
  for (const line of text.split("\n")) {
    const candidate = current === "" ? line : `${current}\n${line}`;
    if (textEncoder.encode(candidate).length <= maxBytes) {
      current = candidate;
      continue;
    }
    push();
    if (textEncoder.encode(line).length <= maxBytes) {
      current = line;
      continue;
    }
    // A single line longer than the cap: cut it by code points.
    let piece = "";
    for (const char of line) {
      if (textEncoder.encode(piece + char).length > maxBytes) {
        chunks.push(piece);
        piece = "";
      }
      piece += char;
    }
    current = piece;
  }
  push();
  return chunks;
}
