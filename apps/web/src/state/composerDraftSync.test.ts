import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { isBusy, moveCaretWithText, readDrafts } from "./composerDraftSync";

it("clears a sent new chat before its thread takes over, and not while it still holds text", () => {
  const environmentId = EnvironmentId.make("laptop");
  const threadId = ThreadId.make("thread-1");
  const draftId = DraftId.make("draft-1");
  const thread = scopeThreadRef(environmentId, threadId);
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(
    { environmentId, projectId: ProjectId.make("project-1") },
    draftId,
    {
      threadId,
    },
  );
  store.setPrompt(draftId, "fix");
  const text = () => readDrafts().texts[scopedThreadKey(thread)];
  expect([text(), isBusy(thread)]).toEqual(["fix", false]);
  store.markDraftThreadPromoting(draftId, thread);
  expect(text()).toBeNull();
  store.clearComposerContent(draftId);
  expect([text(), isBusy(thread)]).toEqual(["", true]);
});

it.each([
  ["text added after the caret", "fix the bug", "fix the bug today", 3, 3],
  ["text added before the caret", "fix the bug", "please fix the bug", 7, 14],
  ["another device's draft put above this one", "mine", "theirs\n\nmine", 2, 10],
  ["a word replaced before the caret", "fix the bug", "fix that bug", 11, 12],
  ["the words around the caret replaced", "fix the bug", "fix a bug", 6, 5],
  ["everything removed", "fix the bug", "", 6, 0],
])("keeps the caret by its words: %s", (_, previous, next, caret, expected) => {
  expect(moveCaretWithText(previous, next, caret)).toBe(expected);
});
