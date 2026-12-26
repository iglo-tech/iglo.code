import {
  AuthDiagnosticsReadScope,
  sessionGrantsScope,
  type SessionGrantInput,
} from "@t3tools/contracts/auth";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export function resolveUsageAccess(
  input: {
    readonly connectionPhase: EnvironmentConnectionPhase;
    readonly session: SessionGrantInput | null;
    readonly hasSessionError: boolean;
  },
  resolve: M = mSource,
) {
  if (input.hasSessionError) {
    return {
      canReadDiagnostics: false,
      isPending: false,
      error: resolve(msg("Could not check this connection's access to diagnostics and usage.")),
    };
  }
  if (input.session === null) {
    // An unprepared offline connection cannot finish its session check. Keep
    // it out of pending totals until the connection starts another attempt.
    const isPending =
      input.connectionPhase === "connected" ||
      input.connectionPhase === "connecting" ||
      input.connectionPhase === "reconnecting";
    return {
      canReadDiagnostics: false,
      isPending,
      error: isPending ? null : resolve(msg("This environment is not connected.")),
    };
  }
  const canReadDiagnostics = sessionGrantsScope(input.session, AuthDiagnosticsReadScope);
  return {
    canReadDiagnostics,
    isPending: false,
    error: canReadDiagnostics
      ? null
      : resolve(msg("This connection does not have access to diagnostics and usage.")),
  };
}

/** What showing an agent in Usage does, for its settings. Null for an agent whose usage it can't read. */
export function usageAccessReadsSentence(driver: string, resolve: M = mSource): string | null {
  switch (driver) {
    case "claudeAgent":
    case "grok":
    case "antigravity":
      return resolve(msg("Counts its session history, and uses its sign-in to check limits."));
    case "opencode":
      return resolve(msg("Counts its usage history, and uses its Go key to check limits."));
    case "cursor":
      return resolve(msg("Gets your usage and limits from Grok Build."));
    case "codex":
    case "pi":
    case "muse":
    case "githubCopilot":
      return resolve(msg("Counts its session history on your Usage page."));
    default:
      return null;
  }
}
