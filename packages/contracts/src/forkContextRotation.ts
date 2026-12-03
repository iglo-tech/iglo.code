import * as Schema from "effect/Schema";

/**
 * Fork: share of a provider's context window at which an idle thread is compacted, or moved to
 * a fresh session with a handoff when its provider cannot compact. Null turns it off.
 */
export const ContextRotationRatio = Schema.Number.check(
  Schema.isBetween({ minimum: 0.5, maximum: 0.95 }),
);
export type ContextRotationRatio = typeof ContextRotationRatio.Type;
export const DEFAULT_CONTEXT_ROTATION_RATIO: ContextRotationRatio = 0.78;
/** The ratios Settings offers; a hand-edited value in range still applies. */
export const CONTEXT_ROTATION_RATIO_PRESETS = [0.6, 0.7, 0.78, 0.85, 0.9] as const;
