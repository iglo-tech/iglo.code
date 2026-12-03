import type { ProviderAdapterV2RuntimePolicy } from "./ProviderAdapter.ts";

/** iglo.code fork: the thread's profile and role block, or "" when the thread has no role. */
export function agentRoleRuntimeInstructions(
  runtimePolicy: Pick<ProviderAdapterV2RuntimePolicy, "agentRoleInstructions"> | undefined,
): string {
  return runtimePolicy?.agentRoleInstructions?.trim() ?? "";
}

const textEncoder = new TextEncoder();

/**
 * Splits the role block into pieces of at most `maxBytes` UTF-8 bytes, on line breaks where it
 * can, for harnesses that cap each context entry (Codex truncates entries over 4,000 bytes).
 */
export function splitAgentRoleInstructions(text: string, maxBytes: number): ReadonlyArray<string> {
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
