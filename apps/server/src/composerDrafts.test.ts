import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type { ComposerDraftItem, ComposerDraftsEvent } from "@t3tools/contracts/composerDraft";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ComposerDrafts from "./composerDrafts.ts";
import * as ServerConfig from "./config.ts";
import * as Sqlite from "./persistence/Sqlite.ts";

const threadId = ThreadId.make("thread-1");

const addThread = (id: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (${id}, 'project-1', 'Thread', 'codex', 'full-access', 'default', '', '', '{}')
    `,
  );

it.layer(
  ComposerDrafts.layer.pipe(
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-composer-drafts-" })),
    Layer.provideMerge(NodeServices.layer),
  ),
)("ComposerDraftService", (it) => {
  it.effect("a draft saved and sent between two reads arrives as cleared", () =>
    Effect.gen(function* () {
      const drafts = yield* ComposerDrafts.ComposerDraftService;
      const sent = ThreadId.make("sent");
      const other = ThreadId.make("other");
      yield* addThread(sent);
      yield* addThread(other);
      const pull = yield* Stream.toPull(drafts.subscribe());
      assert.deepStrictEqual(yield* pull, [{ snapshot: true, drafts: [], keepsItems: true }]);

      const typed = yield* drafts.write({ threadId: sent, text: "fix", baseRevision: 0 });
      const cleared = yield* drafts.write({
        threadId: sent,
        text: "",
        baseRevision: typed.draft.revision,
      });
      const next = yield* drafts.write({ threadId: other, text: "next", baseRevision: 0 });
      assert.deepStrictEqual(yield* pull, [
        {
          snapshot: false,
          drafts: [
            { ...cleared.draft, items: [] },
            { ...next.draft, items: [] },
          ],
        },
      ]);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM composer_drafts`;
    }).pipe(Effect.scoped),
  );

  it.effect("a stale device can neither overwrite a draft nor bring back a sent one", () =>
    Effect.gen(function* () {
      const drafts = yield* ComposerDrafts.ComposerDraftService;
      const sql = yield* SqlClient.SqlClient;
      yield* addThread(threadId);
      const typed = yield* drafts.write({ threadId, text: "fix the bug", baseRevision: 0 });
      assert.isTrue(typed.applied);

      const events = yield* Queue.unbounded<ComposerDraftsEvent>();
      yield* drafts.subscribe().pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      assert.deepStrictEqual(yield* Queue.take(events), {
        snapshot: true,
        drafts: [{ ...typed.draft, items: [] }],
        keepsItems: true,
      });

      const sent = yield* drafts.write({
        threadId,
        text: "",
        baseRevision: typed.draft.revision,
      });
      assert.deepStrictEqual(yield* Queue.take(events), {
        snapshot: false,
        drafts: [sent.draft],
      });
      for (const baseRevision of [0, typed.draft.revision]) {
        assert.deepStrictEqual(
          yield* drafts.write({ threadId, text: "fix the bug!", baseRevision }),
          { applied: false, draft: { ...sent.draft, items: [] } },
        );
      }

      // A revision handed out again would hide the next draft from open subscriptions.
      yield* sql`DELETE FROM composer_drafts`;
      const next = yield* drafts.write({ threadId, text: "next", baseRevision: 0 });
      assert.isAbove(next.draft.revision, sent.draft.revision);
      assert.deepStrictEqual((yield* Queue.take(events)).drafts, [next.draft]);
    }).pipe(Effect.scoped),
  );

  it.effect("a device that missed a save's reply learns whether it was saved", () =>
    Effect.gen(function* () {
      const drafts = yield* ComposerDrafts.ComposerDraftService;
      const sql = yield* SqlClient.SqlClient;
      const thread = ThreadId.make("lost-reply");
      yield* addThread(thread);
      const write = (text: string, baseRevision: number, writeId: string, lost?: string) =>
        drafts.write({
          threadId: thread,
          text,
          baseRevision,
          writeId,
          ...(lost === undefined ? {} : { unanswered: [lost] }),
        });
      const first = yield* write("fix", 0, "a1");
      const again = yield* write("fix it", 0, "a2", "a1");
      assert.isTrue(again.applied);

      const sent = yield* write("", again.draft.revision, "b1");
      const landed = { writeId: "a2", revision: again.draft.revision };
      assert.deepStrictEqual(yield* write("fix it", first.draft.revision, "a3", "a2"), {
        applied: false,
        draft: { ...sent.draft, items: [] },
        landed,
      });
      // A restart drops sent drafts, but still knows the save.
      yield* sql`DELETE FROM composer_drafts`;
      assert.deepStrictEqual(yield* write("fix it", 0, "a4", "a2"), {
        applied: false,
        draft: { threadId: thread, text: "", revision: 0, items: [] },
        landed,
      });
      assert.isTrue((yield* write("never saved", 0, "a5", "a4")).applied);
    }),
  );

  it.effect("a client that knows only text leaves the draft's files in place", () =>
    Effect.gen(function* () {
      const drafts = yield* ComposerDrafts.ComposerDraftService;
      const thread = ThreadId.make("with-file");
      yield* addThread(thread);
      const pull = yield* Stream.toPull(drafts.subscribe());
      yield* pull;
      const items: ReadonlyArray<ComposerDraftItem> = [
        {
          contextId: ComposerContextId.make("file_notes"),
          kind: "file",
          label: "notes.txt",
          version: "pending-a",
          attachmentId: "pending-a",
          data: { name: "notes.txt" },
        },
      ];
      const attached = yield* drafts.write({ threadId: thread, text: "", baseRevision: 0, items });
      assert.deepStrictEqual((yield* pull)[0].drafts, [{ ...attached.draft, items }]);
      const typed = yield* drafts.write({
        threadId: thread,
        text: "read this",
        baseRevision: attached.draft.revision,
      });
      assert.deepStrictEqual((yield* pull)[0].drafts, [typed.draft]);
      const stale = yield* drafts.write({ threadId: thread, text: "", baseRevision: 0, items: [] });
      assert.deepStrictEqual(stale, { applied: false, draft: { ...typed.draft, items } });
    }).pipe(Effect.scoped),
  );

  it.effect("a first save that arrives after the clear does not bring the draft back", () =>
    Effect.gen(function* () {
      const drafts = yield* ComposerDrafts.ComposerDraftService;
      const late = ThreadId.make("late");
      // Discarding a new chat leaves no settings to send with the clear.
      const clear = { threadId: late, text: "", baseRevision: 0, writeId: "c1" };
      assert.isTrue((yield* drafts.write({ ...clear, unanswered: ["f1"] })).applied);
      const first = yield* drafts.write({
        threadId: late,
        text: "fix",
        baseRevision: 0,
        writeId: "f1",
        newChat: { projectId: ProjectId.make("project-1") },
      });
      assert.isFalse(first.applied);
      assert.strictEqual(first.draft.text, "");
    }),
  );

  it.effect("a new chat's draft keeps its settings until its thread exists", () =>
    Effect.gen(function* () {
      const drafts = yield* ComposerDrafts.ComposerDraftService;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM composer_drafts`;
      const chat = ThreadId.make("new-chat");
      const newChat = {
        projectId: ProjectId.make("project-1"),
        runtimeMode: "approval-required" as const,
      };
      const snapshot = Effect.scoped(
        Effect.flatMap(Stream.toPull(drafts.subscribe()), (pull) =>
          Effect.map(pull, ([event]) => event.drafts.map(({ items: _items, ...draft }) => draft)),
        ),
      );
      const refused = yield* Effect.flip(
        drafts.write({ threadId: chat, text: "hi", baseRevision: 0 }),
      );
      assert.strictEqual(refused.message, "This thread no longer exists.");

      const typed = yield* drafts.write({ threadId: chat, text: "hi", baseRevision: 0, newChat });
      assert.deepStrictEqual(typed.draft.newChat, newChat);
      assert.deepStrictEqual(yield* snapshot, [typed.draft]);

      // Another version's settings this one cannot read.
      yield* sql`UPDATE composer_drafts SET new_chat_json = '{"projectId":"project-1","runtimeMode":"later"}'`;
      assert.deepStrictEqual(yield* snapshot, [typed.draft]);

      yield* addThread(chat);
      const { newChat: _newChat, ...threadDraft } = typed.draft;
      assert.deepStrictEqual(yield* snapshot, [threadDraft]);
      const sent = yield* drafts.write({
        threadId: chat,
        text: "",
        baseRevision: typed.draft.revision,
      });
      assert.isTrue(sent.applied);
      assert.deepStrictEqual(yield* snapshot, []);
    }),
  );
});
