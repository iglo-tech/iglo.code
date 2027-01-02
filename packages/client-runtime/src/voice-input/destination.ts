import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";

/**
 * True once the chosen environment is known to be out of reach: the mic stays and a press says so.
 * The first connection attempt does not count, or every launch would call it disconnected.
 */
export const voiceDestinationDisconnected = (phase: EnvironmentConnectionPhase | undefined) =>
  phase !== undefined && phase !== "connected" && phase !== "connecting";
