import type { ClientSettings } from "@t3tools/contracts/settings";

import {
  getClientSettings,
  saveSharedPreference,
  useClientSettings,
  useSharedPreferencesReady,
} from "./hooks/useSettings";

// The server adds the sent entries to its own and drops the oldest, which the last ones here outlive.
const withEntry = <Value>(
  record: Readonly<Record<string, Value>>,
  id: string,
  value: Value,
): Readonly<Record<string, Value>> => {
  const { [id]: _, ...others } = record;
  return { ...others, [id]: value };
};

export const readSectionExpanded = (id: string, initial: boolean) =>
  getClientSettings().expandedSections[id] ?? initial;

export function setSectionExpanded(id: string, expanded: boolean): void {
  void saveSharedPreference("expandedSections", (current) =>
    current[id] === expanded ? current : withEntry(current, id, expanded),
  );
}

const PROJECT_DEFAULT = "project:legacy-project-expansion-default";

/** A folder can go by several keys; the first one with an entry decides. */
export const resolveProjectExpanded = (
  sections: ClientSettings["expandedSections"],
  projectKeys: readonly string[],
) =>
  projectKeys.map((key) => sections[`project:${key}`]).find((expanded) => expanded !== undefined) ??
  sections[PROJECT_DEFAULT] ??
  true;

export function setProjectExpanded(projectKeys: readonly string[], expanded: boolean): void {
  void saveSharedPreference("expandedSections", (current) =>
    projectKeys.reduce((next, key) => withEntry(next, `project:${key}`, expanded), current),
  );
}

/** Whether a section is open, on every device. An id per thread or bot starts with `<kind>:`. */
export function useSectionExpanded(id: string, initial: boolean) {
  const expanded = useClientSettings((settings) => settings.expandedSections[id] ?? initial);
  return [
    expanded,
    (next: boolean | ((current: boolean) => boolean)) =>
      setSectionExpanded(
        id,
        typeof next === "function" ? next(readSectionExpanded(id, initial)) : next,
      ),
  ] as const;
}

type DismissedNotices = ClientSettings["dismissedNotices"];

/** Null until the shared preferences are known, so a notice closed elsewhere does not flash. */
export function useDismissedNotices(): DismissedNotices | null {
  const ready = useSharedPreferencesReady();
  const dismissed = useClientSettings((settings) => settings.dismissedNotices);
  return ready ? dismissed : null;
}

/** Closes a notice on every device. The value says when it may return, if it ever does. */
export function dismissNotice(id: string, value: DismissedNotices[string] = true): void {
  void saveSharedPreference("dismissedNotices", (current) =>
    current[id] === value ? current : withEntry(current, id, value),
  );
}
