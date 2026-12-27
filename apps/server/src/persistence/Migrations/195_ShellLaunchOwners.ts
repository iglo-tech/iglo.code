import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Shell trims need the launch graph even when its owners are too old to read.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_launch_owners_idx
    ON orchestration_v2_projection_threads(
      thread_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.launchedByThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.bot.botId') END
    )
    WHERE deleted_at IS NULL AND archived_at IS NULL AND (
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.launchedByThreadId') END IS NOT NULL OR
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.bot.botId') END IS NOT NULL
    )
  `;
});
