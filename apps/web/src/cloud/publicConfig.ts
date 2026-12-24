import { relayClerkTokenOptions } from "@t3tools/shared/relayAuth";
import type { TelemetryTier } from "@t3tools/contracts/settings";
import type { RelayClientTracingConfig } from "@t3tools/shared/relayTracing";
import * as Schema from "effect/Schema";

export class CloudPublicConfigMissingError extends Schema.TaggedError<CloudPublicConfigMissingError>()(
  "CloudPublicConfigMissingError",
  {
    key: Schema.Literal("clerkJwtTemplate"),
  },
) {
  override get message(): string {
    return "T3 Connect is not available in iglo.code.";
  }
}

export interface CloudPublicConfig {
  readonly clerkPublishableKey: string | null;
  readonly clerkJwtTemplate: string | null;
  readonly relayUrl: string | null;
  readonly relayTracing: {
    readonly tracesUrl: string | null;
    readonly tracesDataset: string | null;
    readonly tracesToken: string | null;
  };
}

/** iglo.code does not run T3 Connect, so no build or runtime value configures the relay or Clerk. */
export function resolveCloudPublicConfig(): CloudPublicConfig {
  return {
    clerkPublishableKey: null,
    clerkJwtTemplate: null,
    relayUrl: null,
    relayTracing: { tracesUrl: null, tracesDataset: null, tracesToken: null },
  };
}

/** Upstream relays the primary server's tracing permission here; with no relay it is unused. */
export function setServerRelayTelemetry(_allowed: boolean | null): void {}

export function resolveRelayTracingConfig(): RelayClientTracingConfig | null {
  return null;
}

// This device's telemetry choice. Unknown until it loads, and nothing is sent until then.
let clientTelemetryTier: TelemetryTier | null = null;

export function setClientTelemetryTier(tier: TelemetryTier | null): void {
  clientTelemetryTier = tier;
}

export const getClientTelemetryTier = () => clientTelemetryTier;

// The settings store imports the connection modules, so it registers its reader here instead.
let readClientLabs: () => ReadonlyArray<string> = () => [];
export function setClientLabsReader(read: () => ReadonlyArray<string>): void {
  readClientLabs = read;
}

/** Names of the Labs toggles that are on in this browser, sent to hosts at Full only. */
export const getClientLabs = () => (clientTelemetryTier === "full" ? readClientLabs() : []);

export function hasCloudPublicConfig(): boolean {
  return false;
}

export function resolveRelayClerkTokenOptions() {
  const { clerkJwtTemplate } = resolveCloudPublicConfig();
  if (!clerkJwtTemplate) {
    throw new CloudPublicConfigMissingError({ key: "clerkJwtTemplate" });
  }
  return relayClerkTokenOptions(clerkJwtTemplate);
}
