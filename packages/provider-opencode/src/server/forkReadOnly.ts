/**
 * Fork: read-only (consultation) threads on OpenCode. OpenCode 2 denies everything but reads by
 * permission rule (see `sessionRules`), which also covers MCP tools from opencode.json. OpenCode
 * 1.x cannot be shown to gate MCP tools by its rules, so it refuses read-only turns.
 */
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

export const v1ReadOnlyRefusal = (
  runtimePolicy: Pick<ProviderAdapter.ProviderAdapterV2RuntimePolicy, "readOnly">,
): string | undefined =>
  runtimePolicy.readOnly === true
    ? "OpenCode 1.x cannot keep its own MCP servers off, so it cannot run a read-only thread. Update to OpenCode 2 or consult with Codex or Claude."
    : undefined;
