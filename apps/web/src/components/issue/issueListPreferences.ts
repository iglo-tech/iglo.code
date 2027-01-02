import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as Schema from "effect/Schema";

import { getClientSettings, saveSharedPreference } from "~/hooks/useSettings";

import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ISSUE_LIST_MAX_EXCLUDED_PROJECTS,
  IssueInvolvement,
  IssueListState,
} from "@t3tools/contracts/issue";

/**
 * What the issues page remembers between visits; the selection in the URL is not part of it.
 * `who` and `status` rather than `involvement` and `state`: the router merges every route's
 * search into one type for `navigate`, and sharing the pull-request page's key names would widen
 * its own literal unions with this page's values.
 */
export interface IssueListPreferences {
  readonly who: IssueInvolvement;
  readonly status: IssueListState;
  /** Projects left out of the list, so a project added later shows. */
  readonly hideProjects?: ReadonlyArray<readonly [EnvironmentId, ProjectId]> | undefined;
  readonly host?: string | undefined;
  readonly q?: string | undefined;
  /** `label`, `assignee` and `order` for the same reason: the pull-request page has `labels` and `sort`. */
  readonly label?: ReadonlyArray<string> | undefined;
  readonly assignee?: string | undefined;
  readonly order?: "created" | undefined;
}

const DEFAULT_ISSUE_LIST_PREFERENCES = {
  who: "all",
  status: "open",
} as const satisfies IssueListPreferences;

const TEXT_MAX = 200;
const LABELS_MAX = 20;
const BoundedPreference = Schema.String.check(Schema.isMaxLength(TEXT_MAX));

export const boundIssueFilterText = (value: string) => graphemePrefix(value, TEXT_MAX);

export const IssueListPreferencesSchema = Schema.Struct({
  who: IssueInvolvement,
  status: IssueListState,
  hideProjects: Schema.optional(
    Schema.Array(Schema.Tuple([EnvironmentId, ProjectId])).check(
      Schema.isMaxLength(ISSUE_LIST_MAX_EXCLUDED_PROJECTS),
    ),
  ),
  host: Schema.optional(BoundedPreference),
  q: Schema.optional(BoundedPreference),
  label: Schema.optional(Schema.Array(BoundedPreference).check(Schema.isMaxLength(LABELS_MAX))),
  assignee: Schema.optional(BoundedPreference),
  order: Schema.optional(Schema.Literal("created")),
});
const decodePreferences = Schema.decodeUnknownOption(IssueListPreferencesSchema);

/** Only list controls are remembered. The selected issue remains a URL and right-panel concern. */
export function issueListPreferences(search: {
  readonly who: IssueInvolvement;
  readonly status: IssueListState;
  readonly hideProjects?: ReadonlyArray<readonly [EnvironmentId, ProjectId]> | undefined;
  readonly host?: string | undefined;
  readonly q?: string | undefined;
  readonly label?: ReadonlyArray<string> | undefined;
  readonly assignee?: string | undefined;
  readonly order?: "created" | undefined;
}): IssueListPreferences {
  const host = search.host ? boundIssueFilterText(search.host) : "";
  const q = search.q ? boundIssueFilterText(search.q) : "";
  const label = search.label
    ?.slice(0, LABELS_MAX)
    .map(boundIssueFilterText)
    .filter((entry) => entry.length > 0);
  const assignee = search.assignee ? boundIssueFilterText(search.assignee) : "";
  return {
    who: search.who,
    status: search.status,
    ...(search.hideProjects?.length
      ? { hideProjects: search.hideProjects.slice(0, ISSUE_LIST_MAX_EXCLUDED_PROJECTS) }
      : {}),
    ...(host ? { host } : {}),
    ...(q ? { q } : {}),
    ...(label?.length ? { label } : {}),
    ...(assignee ? { assignee } : {}),
    ...(search.order ? { order: search.order } : {}),
  };
}

export function readIssueListPreferences(): IssueListPreferences {
  const decoded = decodePreferences(getClientSettings().issueListPreferences);
  return decoded._tag === "Some"
    ? issueListPreferences(decoded.value)
    : DEFAULT_ISSUE_LIST_PREFERENCES;
}

export function writeIssueListPreferences(preferences: IssueListPreferences): void {
  void saveSharedPreference(
    "issueListPreferences",
    issueListPreferences(preferences) as unknown as Schema.JsonObject,
  );
}
