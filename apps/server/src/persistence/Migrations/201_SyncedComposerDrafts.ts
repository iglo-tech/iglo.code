import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Fork-only id and name for the table of pingdotgg/t3code#67310, so upstream's own
// `ComposerDrafts` migration can later join under its name. `IF NOT EXISTS` lets either run first.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // AUTOINCREMENT never hands out a revision twice, even after the newest draft is deleted.
  yield* sql`
    CREATE TABLE IF NOT EXISTS composer_drafts (
      revision INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL UNIQUE,
      text TEXT NOT NULL,
      new_chat_json TEXT
    )
  `;
  // Which writes were saved, without their text, for devices that never got the reply.
  yield* sql`
    CREATE TABLE IF NOT EXISTS composer_draft_writes (
      thread_id TEXT NOT NULL,
      write_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      saved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (thread_id, write_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS composer_draft_writes_saved_at_idx
    ON composer_draft_writes(saved_at)
  `;
});
