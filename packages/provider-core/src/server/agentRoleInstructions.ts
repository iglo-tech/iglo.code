import type { ProviderAdapterV2RuntimePolicy } from "./ProviderAdapter.ts";

/** iglo.code fork: the thread's profile and role block, or "" when the thread has no role. */
export function agentRoleRuntimeInstructions(
  runtimePolicy: Pick<ProviderAdapterV2RuntimePolicy, "agentRoleInstructions"> | undefined,
): string {
  return runtimePolicy?.agentRoleInstructions?.trim() ?? "";
}

/** The composed profile and role, which Codex and Muse carry on every turn, stay under this. */
export const AGENT_ROLE_INSTRUCTIONS_MAX_BYTES = 16 * 1024;

const textEncoder = new TextEncoder();

/**
 * Entries for a harness that keeps context entries by key (Codex): always the same key set, so a
 * shorter role blanks the entries it no longer fills instead of leaving their old text behind.
 */
export function agentRoleContextEntries(
  text: string,
  maxBytes: number,
): ReadonlyArray<readonly [key: string, value: string]> {
  const chunks = splitAgentRoleInstructions(text, maxBytes);
  if (chunks.length === 0) return [];
  // Each two consecutive chunks hold more than maxBytes, which bounds the count under the cap.
  const count = Math.max(
    chunks.length,
    Math.ceil((2 * AGENT_ROLE_INSTRUCTIONS_MAX_BYTES) / maxBytes) + 1,
  );
  return Array.from({ length: count }, (_, index) => [
    `t3_code_agent_role_${String(index + 1).padStart(2, "0")}`,
    chunks[index] ?? "",
  ]);
}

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
