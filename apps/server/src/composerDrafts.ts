import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type ComposerDraft,
  ComposerDraftError,
  COMPOSER_DRAFT_MAX_ITEMS_LENGTH,
  ComposerDraftItem,
  ComposerNewChat,
  type ComposerDraftsEvent,
  type ComposerDraftWriteInput,
  type ComposerDraftWriteResult,
} from "@t3tools/contracts/composerDraft";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { renewPendingAttachments, sweepPendingAttachments } from "./assets/AttachmentUpload.ts";
import * as ServerConfig from "./config.ts";

export class ComposerDraftService extends Context.Service<
  ComposerDraftService,
  {
    /** Every unsent draft, then the ones that change. */
    readonly subscribe: () => Stream.Stream<ComposerDraftsEvent, ComposerDraftError>;
    readonly write: (
      input: ComposerDraftWriteInput,
    ) => Effect.Effect<ComposerDraftWriteResult, ComposerDraftError>;
  }
>()("t3/composerDrafts/ComposerDraftService") {}

/** How long a closed device can stay away and still learn that its unanswered write was saved. */
const LOST_REPLY_DAYS = 90;

const decodeRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      text: Schema.String,
      revision: Schema.Int,
      newChatJson: Schema.NullOr(Schema.String),
      itemsJson: Schema.NullOr(Schema.String),
    }),
  ),
);
const NewChatJson = Schema.fromJsonString(ComposerNewChat);
const encodeNewChat = Schema.encodeEffect(NewChatJson);
const decodeNewChat = Schema.decodeUnknownOption(NewChatJson);
const decodeProject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ projectId: ComposerNewChat.fields.projectId })),
);
/** Settings saved by another version must not hide the text, nor let the agent do more. */
const readNewChat = (json: string): Option.Option<ComposerNewChat> =>
  Option.orElse(decodeNewChat(json), () =>
    Option.map(decodeProject(json), ({ projectId }) => ({
      projectId,
      runtimeMode: "approval-required" as const,
    })),
  );

const ItemsJson = Schema.fromJsonString(Schema.Array(ComposerDraftItem));
const encodeItems = Schema.encodeEffect(ItemsJson);
const decodeItems = Schema.decodeUnknownEffect(ItemsJson);

interface StoredDraft {
  readonly draft: ComposerDraft;
  readonly itemsJson: string | null;
}

const readDrafts = Effect.fnUntraced(function* (rows: unknown) {
  const decoded = yield* decodeRows(rows);
  return decoded.map(({ newChatJson, itemsJson, ...draft }): StoredDraft => {
    const newChat = newChatJson === null ? Option.none() : readNewChat(newChatJson);
    return {
      draft: Option.isSome(newChat) ? { ...draft, newChat: newChat.value } : draft,
      itemsJson,
    };
  });
});

const withItems = ({ draft, itemsJson }: StoredDraft) =>
  Effect.map(itemsJson === null ? Effect.succeed([]) : decodeItems(itemsJson), (items) => ({
    ...draft,
    items,
  }));

const attachmentIds = (items: ReadonlyArray<ComposerDraftItem>) =>
  new Set(items.flatMap(({ attachmentId }) => attachmentId ?? []));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A cleared row only tells open subscriptions about the clear, and none is open yet.
  yield* sql`DELETE FROM composer_drafts WHERE text = '' AND items_json IS NULL`.pipe(
    Effect.ignore({ log: true }),
  );
  yield* sql`
    DELETE FROM composer_draft_writes WHERE saved_at < datetime('now', ${`-${LOST_REPLY_DAYS} days`})
  `.pipe(Effect.ignore({ log: true }));
  yield* sweepPendingAttachments(yield* Clock.currentTimeMillis);
  const context = yield* Effect.context<FileSystem.FileSystem | ServerConfig.ServerConfig>();
  // Subscribers read what changed since their last read, so they need only the newest signal.
  const changes = yield* PubSub.sliding<void>(1);
  const threads = sql`orchestration_v2_projection_threads`;
  // Once a new chat's thread exists, its draft is that thread's.
  const columns = sql`draft.thread_id AS "threadId", draft.text, draft.revision,
    draft.items_json AS "itemsJson",
    CASE WHEN thread.thread_id IS NULL THEN draft.new_chat_json END AS "newChatJson"`;
  const drafts = sql`composer_drafts AS draft LEFT JOIN ${threads} AS thread USING (thread_id)`;

  const readSince = Effect.fn("ComposerDraftService.readSince")(function* (
    revision: number,
    snapshot: boolean,
  ) {
    const rows = yield* sql`
        SELECT ${columns}
        FROM ${drafts}
        WHERE draft.revision > ${revision} AND thread.deleted_at IS NULL
          AND (thread.thread_id IS NOT NULL OR draft.new_chat_json IS NOT NULL)
          AND (${snapshot ? 0 : 1} OR draft.text <> '' OR draft.items_json IS NOT NULL)
        ORDER BY draft.revision
      `.pipe(NodeSqliteClient.readOnly);
    return yield* readDrafts(rows);
  });

  const subscribe: ComposerDraftService["Service"]["subscribe"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading so a change between the two is not lost.
        const subscription = yield* PubSub.subscribe(changes);
        let seen = 0;
        /** Typing saves a draft often, and its items can be far larger than the text. */
        const sentItems = new Map<ThreadId, string | null>();
        const read = (snapshot: boolean) =>
          Effect.suspend(() => readSince(seen, snapshot)).pipe(
            Effect.flatMap((stored) =>
              Effect.forEach(stored, ({ draft, itemsJson }) => {
                if (sentItems.get(draft.threadId) === itemsJson) return Effect.succeed(draft);
                sentItems.set(draft.threadId, itemsJson);
                return withItems({ draft, itemsJson });
              }),
            ),
            Effect.mapError(
              (cause) =>
                new ComposerDraftError({ message: "Could not read unsent drafts.", cause }),
            ),
            Effect.map((drafts): ComposerDraftsEvent => {
              seen = drafts.at(-1)?.revision ?? seen;
              return { snapshot, drafts, ...(snapshot ? { keepsItems: true as const } : {}) };
            }),
          );
        return Stream.concat(
          Stream.fromEffect(read(true)),
          Stream.fromSubscription(subscription).pipe(
            Stream.mapEffect(() => read(false)),
            Stream.filter((event) => event.drafts.length > 0),
          ),
        );
      }),
    );

  const write: ComposerDraftService["Service"]["write"] = Effect.fn("ComposerDraftService.write")(
    function* ({ threadId, text, items, baseRevision, newChat, writeId, unanswered = [] }) {
      const save = Effect.gen(function* () {
        const rows = yield* sql`
          SELECT ${columns} FROM ${drafts} WHERE draft.thread_id = ${threadId}
        `;
        const { draft: current, itemsJson } = (yield* readDrafts(rows))[0] ?? {
          draft: { threadId, text: "", revision: 0 },
          itemsJson: null,
        };
        const [landed] =
          unanswered.length === 0
            ? []
            : yield* sql<{ readonly writeId: string; readonly revision: number }>`
                SELECT write_id AS "writeId", revision FROM composer_draft_writes
                WHERE thread_id = ${threadId} AND revision > ${baseRevision}
                  AND write_id IN ${sql.in(unanswered)}
                ORDER BY revision DESC LIMIT 1
              `;
        if (current.revision !== (landed?.revision ?? baseRevision)) {
          return {
            applied: false,
            draft: yield* withItems({ draft: current, itemsJson }),
            ...(landed ? { landed } : {}),
          };
        }
        const nextItemsJson =
          items === undefined ? itemsJson : items.length === 0 ? null : yield* encodeItems(items);
        if ((nextItemsJson?.length ?? 0) > COMPOSER_DRAFT_MAX_ITEMS_LENGTH) {
          return yield* new ComposerDraftError({ message: "The draft holds too much to save." });
        }
        const empty = text === "" && nextItemsJson === null;
        // An unanswered first save may still arrive; only a stored clear makes it a late one.
        if (empty && current.revision === 0 && unanswered.length === 0) {
          return { applied: true, draft: current };
        }
        const [thread] = yield* sql<{ readonly deletedAt: string | null }>`
          SELECT deleted_at AS "deletedAt" FROM ${threads} WHERE thread_id = ${threadId}
        `;
        const chat = thread === undefined ? (newChat ?? current.newChat) : undefined;
        if (thread === undefined ? chat === undefined && !empty : thread.deletedAt !== null) {
          return yield* new ComposerDraftError({ message: "This thread no longer exists." });
        }
        const newChatJson = chat === undefined ? null : yield* encodeNewChat(chat);
        if (items !== undefined && nextItemsJson !== itemsJson) {
          const before = attachmentIds((yield* withItems({ draft: current, itemsJson })).items);
          const after = attachmentIds(items);
          yield* renewPendingAttachments(
            [...before, ...after].filter((id) => !before.has(id) || !after.has(id)),
          );
        }
        // Replacing the row, rather than updating it, is what gives it a new revision.
        const saved = yield* sql`
          INSERT OR REPLACE INTO composer_drafts (thread_id, text, new_chat_json, items_json)
          VALUES (${threadId}, ${text}, ${newChatJson}, ${nextItemsJson})
          RETURNING thread_id AS "threadId", text, revision, new_chat_json AS "newChatJson",
            items_json AS "itemsJson"
        `;
        const { draft } = (yield* readDrafts(saved))[0]!;
        if (writeId !== undefined) {
          yield* sql`
            INSERT OR REPLACE INTO composer_draft_writes (thread_id, write_id, revision)
            VALUES (${threadId}, ${writeId}, ${draft.revision})
          `;
        }
        return { applied: true, draft };
      });
      // Uninterruptible so a cancelled request cannot commit without telling subscribers.
      return yield* sql.withTransaction(save).pipe(
        Effect.provide(context),
        Effect.catchIf(
          (error) => error._tag !== "ComposerDraftError",
          (cause) =>
            Effect.fail(new ComposerDraftError({ message: "Could not save the draft.", cause })),
        ),
        Effect.tap(({ applied }) => (applied ? PubSub.publish(changes, undefined) : Effect.void)),
        Effect.uninterruptible,
      );
    },
  );

  return ComposerDraftService.of({ subscribe, write });
});

export const layer = Layer.effect(ComposerDraftService, make);
