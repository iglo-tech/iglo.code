import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The project of the thread or run that started it; null for a run started outside both.
  yield* sql`ALTER TABLE workflow_runs ADD COLUMN origin_project_id TEXT`;
});
