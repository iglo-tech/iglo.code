import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`
    CREATE TABLE IF NOT EXISTS thread_watches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      watcher_id TEXT NOT NULL,
      lead_id TEXT NOT NULL UNIQUE,
      wake_on_done INTEGER NOT NULL,
      manage_context INTEGER NOT NULL,
      paused INTEGER NOT NULL DEFAULT 0,
      event TEXT,
      failure TEXT,
      summary TEXT,
      updated_at TEXT,
      pending_at INTEGER,
      observed_run_id TEXT,
      CHECK (watcher_id <> lead_id)
    )
  `);
  yield* sql.unsafe(
    "CREATE INDEX IF NOT EXISTS thread_watches_watcher_idx ON thread_watches(watcher_id)",
  );
});
