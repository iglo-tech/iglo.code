import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { ProviderAuthMethod, ProviderInstallState } from "./providerSetup.ts";
import { ServerProviderAuthStatus, ServerProviderState } from "./server.ts";

/** Results of the `iglo-code_provider_*` MCP tools, which `iglo.code provider` also reads. */
export const ProviderMcpSummary = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  displayName: Schema.optional(TrimmedNonEmptyString),
  enabled: Schema.Boolean,
  installed: Schema.Boolean,
  version: Schema.NullOr(TrimmedNonEmptyString),
  status: ServerProviderState,
  auth: Schema.Struct({
    status: ServerProviderAuthStatus,
    label: Schema.optional(TrimmedNonEmptyString),
    email: Schema.optional(TrimmedNonEmptyString),
  }),
  message: Schema.optional(TrimmedNonEmptyString),
  canInstall: Schema.Boolean,
  canSignIn: Schema.Boolean,
  latestVersion: Schema.optional(TrimmedNonEmptyString),
  canUpdate: Schema.Boolean,
  next: Schema.optional(Schema.String),
});
export type ProviderMcpSummary = typeof ProviderMcpSummary.Type;

/**
 * One provider's wanted state across linked environments: the newest record wins. It names a
 * runtime only; credentials and sign-ins never travel with it.
 */
export const ProviderFleetSyncRecord = Schema.Struct({
  driver: ProviderDriverKind,
  present: Schema.Boolean,
  changedAt: IsoDateTime,
  /** The environment where a person or agent made the change. */
  origin: Schema.String,
});
export type ProviderFleetSyncRecord = typeof ProviderFleetSyncRecord.Type;

/** What this environment did with a record; tried again only for a newer record, or up to a few times on failure. */
export const ProviderFleetSyncOutcome = Schema.Struct({
  driver: ProviderDriverKind,
  changedAt: IsoDateTime,
  result: Schema.Literals(["local", "installed", "removed", "unchanged", "skipped", "failed"]),
  detail: Schema.optional(Schema.String),
  attempts: Schema.Int,
  /** When a failure that may pass is tried again. */
  retryAt: Schema.optional(IsoDateTime),
});
export type ProviderFleetSyncOutcome = typeof ProviderFleetSyncOutcome.Type;

export const ProviderFleetSyncState = Schema.Struct({
  enabled: Schema.Boolean,
  localOnly: Schema.Array(ProviderDriverKind),
  records: Schema.Array(ProviderFleetSyncRecord),
  outcomes: Schema.Array(ProviderFleetSyncOutcome),
});
export type ProviderFleetSyncState = typeof ProviderFleetSyncState.Type;

export const ProviderMcpStatusResult = Schema.Struct({
  providers: Schema.Array(ProviderMcpSummary),
  install: Schema.optional(ProviderInstallState),
  /** Absent from servers that predate provider sync; their peers then leave them out of it. */
  sync: Schema.optional(ProviderFleetSyncState),
});

export const ProviderMcpInstallResult = Schema.Struct({
  done: Schema.Boolean,
  install: Schema.optional(ProviderInstallState),
  provider: Schema.optional(ProviderMcpSummary),
  message: Schema.optional(Schema.String),
});

export const ProviderMcpSignInResult = Schema.Struct({
  phase: Schema.Literals([
    "idle",
    "starting",
    "waiting",
    "verifying",
    "succeeded",
    "failed",
    "cancelled",
  ]),
  flowId: Schema.NullOr(Schema.String),
  url: Schema.optional(Schema.String),
  userCode: Schema.optional(Schema.String),
  needs: Schema.optional(Schema.Literals(["open_url", "code", "settings"])),
  /** The sign-in page may redirect to an address the user pastes back as `callbackUrl`. */
  acceptsCallback: Schema.optional(Schema.Boolean),
  /** What the sign-in page calls the code to hand back, when `needs` is `code`. */
  codeLabel: Schema.optional(Schema.String),
  message: Schema.NullOr(Schema.String),
  methods: Schema.optional(Schema.Array(ProviderAuthMethod)),
  provider: Schema.optional(ProviderMcpSummary),
});
export type ProviderMcpStatusResult = typeof ProviderMcpStatusResult.Type;
export type ProviderMcpInstallResult = typeof ProviderMcpInstallResult.Type;
export type ProviderMcpSignInResult = typeof ProviderMcpSignInResult.Type;

export const ProviderMcpFleetResult = Schema.Struct({
  environments: Schema.Array(
    Schema.Struct({
      environmentId: EnvironmentId,
      label: Schema.String,
      here: Schema.Boolean,
      /** Whether this machine follows that one's provider changes: it holds a full-access link here. */
      followed: Schema.optional(Schema.Boolean),
      error: Schema.optional(Schema.String),
      sync: Schema.optional(ProviderFleetSyncState),
      providers: Schema.Array(ProviderMcpSummary),
    }),
  ),
});
export type ProviderMcpFleetResult = typeof ProviderMcpFleetResult.Type;
