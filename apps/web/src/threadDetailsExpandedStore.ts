import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { readSectionExpanded, setSectionExpanded, useSectionExpanded } from "./sharedViewState";

export type ThreadDetailsExpandableSection = "pullRequests" | "issues";

const SECTIONS: ReadonlyArray<ThreadDetailsExpandableSection> = ["pullRequests", "issues"];

const sectionId = (ref: ScopedThreadRef, section: ThreadDetailsExpandableSection) =>
  `thread:${scopedThreadKey(ref)}:${section}`;

export const useThreadDetailsExpanded = (
  ref: ScopedThreadRef | null,
  section: ThreadDetailsExpandableSection,
): boolean => useSectionExpanded(ref === null ? "" : sectionId(ref, section), false)[0];

export const readThreadDetailsExpanded = (
  ref: ScopedThreadRef,
  section: ThreadDetailsExpandableSection,
): boolean => readSectionExpanded(sectionId(ref, section), false);

export const setThreadDetailsExpanded = (
  ref: ScopedThreadRef,
  section: ThreadDetailsExpandableSection,
  expanded: boolean,
): void => setSectionExpanded(sectionId(ref, section), expanded);

export function removeThreadDetailsExpanded(ref: ScopedThreadRef): void {
  for (const section of SECTIONS)
    if (readThreadDetailsExpanded(ref, section)) setThreadDetailsExpanded(ref, section, false);
}
