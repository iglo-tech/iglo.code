import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** A role's slug, which is also its file name: `<rolesDirectory>/<name>.md`. */
export const AgentRoleName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/, {
    message: "Use 1-64 lowercase letters, digits, or dashes, starting with a letter or digit.",
  }),
);
export type AgentRoleName = typeof AgentRoleName.Type;

/** A user role file's frontmatter. The body is never sent to clients. */
export const AgentRoleSummary = Schema.Struct({
  name: AgentRoleName,
  description: Schema.String,
  scope: Schema.Array(Schema.String),
  allowed: Schema.Array(Schema.String),
  consults: Schema.Array(Schema.String),
  /** A cron expression. iglo.code never creates a schedule from it. */
  schedule: Schema.NullOr(Schema.String),
  /** Absolute path of the role's private operational registry. */
  registry: Schema.String,
  file: Schema.String,
});
export type AgentRoleSummary = typeof AgentRoleSummary.Type;

export const AgentRoleFileProblem = Schema.Struct({
  file: Schema.String,
  message: Schema.String,
});
export type AgentRoleFileProblem = typeof AgentRoleFileProblem.Type;

export const AgentRoleSourceStatus = Schema.Literals(["unset", "ok", "missing", "invalid"]);
export type AgentRoleSourceStatus = typeof AgentRoleSourceStatus.Type;

export const AgentRolesListResult = Schema.Struct({
  rolesDirectory: Schema.Struct({
    path: Schema.String,
    status: AgentRoleSourceStatus,
    message: Schema.optional(Schema.String),
  }),
  profile: Schema.Struct({
    path: Schema.String,
    status: AgentRoleSourceStatus,
    message: Schema.optional(Schema.String),
  }),
  roles: Schema.Array(AgentRoleSummary),
  problems: Schema.Array(AgentRoleFileProblem),
});
export type AgentRolesListResult = typeof AgentRolesListResult.Type;

export class AgentRolesError extends Schema.TaggedError<AgentRolesError>()("AgentRolesError", {
  message: TrimmedNonEmptyString,
}) {}
