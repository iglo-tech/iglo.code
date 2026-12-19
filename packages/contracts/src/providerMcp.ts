import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { ProviderAuthMethod, ProviderInstallState } from "./providerSetup.ts";
import { ServerProviderAuthStatus, ServerProviderState } from "./server.ts";

/** Results of the `provider_*` MCP tools, which `iglo.code provider` also reads. */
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
  /** The CLI on this device the provider runs, as resolved from Binary path or PATH. */
  executablePath: Schema.optional(TrimmedNonEmptyString),
  /** The vendor's own install command, offered while the CLI is missing. */
  installCommand: Schema.optional(TrimmedNonEmptyString),
  canInstall: Schema.Boolean,
  canSignIn: Schema.Boolean,
  latestVersion: Schema.optional(TrimmedNonEmptyString),
  canUpdate: Schema.Boolean,
  next: Schema.optional(Schema.String),
});
export type ProviderMcpSummary = typeof ProviderMcpSummary.Type;

export const ProviderMcpStatusResult = Schema.Struct({
  providers: Schema.Array(ProviderMcpSummary),
  install: Schema.optional(ProviderInstallState),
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
      error: Schema.optional(Schema.String),
      providers: Schema.Array(ProviderMcpSummary),
    }),
  ),
});
export type ProviderMcpFleetResult = typeof ProviderMcpFleetResult.Type;
