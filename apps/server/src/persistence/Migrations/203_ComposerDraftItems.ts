import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** What a draft holds beside its text, and null when that is nothing. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(composer_drafts)`;
  if (columns.some(({ name }) => name === "items_json")) return;
  yield* sql`ALTER TABLE composer_drafts ADD COLUMN items_json TEXT`;
});
