import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { expect, it } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { openDownloadedItem } from "../lib/composerDraftItems";
import { applySyncedDraft, isBusy, moveCaretWithText, readDrafts } from "./composerDraftSync";

it("gives another device everything a draft holds, and keeps what it cannot open", () => {
  const environmentId = EnvironmentId.make("laptop");
  const source = scopeThreadRef(environmentId, ThreadId.make("source"));
  const target = scopeThreadRef(environmentId, ThreadId.make("target"));
  const store = useComposerDraftStore.getState();
  store.updateContent(source, (draft) => ({
    ...draft,
    prompt: "look",
    files: [
      {
        type: "file",
        id: "notes",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        file: null,
        uploadedAttachmentId: "pending-00000000-0000-4000-8000-000000000001-txt",
        uploadEnvironmentId: environmentId,
      },
    ],
    terminalContexts: [
      {
        id: "term",
        threadId: source.threadId,
        createdAt: "",
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 2,
        text: "npm test",
      },
    ],
    reviewComments: [
      {
        id: "comment",
        sectionId: "section",
        sectionTitle: "Changes",
        filePath: "src/a.ts",
        startIndex: 0,
        endIndex: 1,
        rangeLabel: "L1",
        text: "rename this",
        diff: "+a",
      },
    ],
    threadContexts: [threadContextRecord(scopeThreadRef(environmentId, ThreadId.make("a")), "A")],
    awaitedItems: [
      {
        contextId: ComposerContextId.make("later_1"),
        kind: "later",
        label: "From a newer version",
        version: "",
        data: { any: "thing" },
      },
    ],
  }));
  const contentOf = (thread: typeof source) => readDrafts().contents[scopedThreadKey(thread)]!;
  const content = contentOf(source);
  applySyncedDraft(target, content);
  expect(contentOf(target)).toEqual(content);
  expect(store.getComposerDraft(target)?.awaitedItems.map(({ kind }) => kind)).toEqual(["later"]);

  applySyncedDraft(target, { text: "look", items: [] });
  expect(contentOf(target)).toEqual({ text: "look", items: [] });
});

it("loads a file from the server that has it after its chat moves to another one", () => {
  const first = EnvironmentId.make("first");
  const second = EnvironmentId.make("second");
  const threadId = ThreadId.make("moving");
  const draftId = DraftId.make("moving");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(
    { environmentId: first, projectId: ProjectId.make("project-1") },
    draftId,
    { threadId },
  );
  const attachmentId = "pending-00000000-0000-4000-8000-000000000002-txt";
  const file = {
    contextId: ComposerContextId.make("file_notes"),
    kind: "file",
    label: "notes.txt",
    data: { name: "notes.txt", mimeType: "text/plain", sizeBytes: 5 },
  };
  applySyncedDraft(scopeThreadRef(first, threadId), {
    text: "read",
    items: [{ ...file, version: attachmentId, attachmentId }],
  });
  const project = { environmentId: second, projectId: ProjectId.make("project-2") };
  store.setDraftThreadContext(draftId, { projectRef: project });
  const draft = store.getComposerDraft(draftId)!;
  expect(draft.awaitedItems).toMatchObject([{ attachmentId, uploadEnvironmentId: first }]);
  const moved = readDrafts().contents[scopedThreadKey(scopeThreadRef(second, threadId))];
  expect(moved?.items).toEqual([{ ...file, version: "" }]);
  const loaded = openDownloadedItem(draft.awaitedItems[0]!, second, new Blob(["hello"]));
  expect(loaded).toMatchObject({ type: "file", id: "notes", sizeBytes: 5 });
  expect(loaded).not.toHaveProperty("uploadedAttachmentId");
});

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
  const text = () => readDrafts().contents[scopedThreadKey(thread)]?.text;
  expect([text(), isBusy(thread)]).toEqual(["fix", false]);
  store.markDraftThreadPromoting(draftId, thread);
  expect(readDrafts().contents[scopedThreadKey(thread)]).toBeNull();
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
