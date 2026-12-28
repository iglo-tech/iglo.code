import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Keep historical modes on events and attempts. Repair only the policy for the next turn.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    WITH RECURSIVE threads AS MATERIALIZED (
      SELECT thread_id, json_extract(payload_json, '$.linkOrigin.sessionId') AS link,
        json_type(payload_json, '$.bot.brief') = 'text' OR
          json_type(payload_json, '$.botTask') = 'true' AS bot,
        CASE
          WHEN json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
            THEN json_extract(payload_json, '$.lineage.parentThreadId')
          WHEN json_extract(payload_json, '$.creationSource') = 'mcp'
            THEN json_extract(payload_json, '$.launchedByThreadId')
        END AS parent
      FROM orchestration_v2_projection_threads WHERE json_valid(payload_json)
    ), managed(id, link) AS (
      SELECT thread_id, link FROM threads WHERE bot
      UNION
      SELECT child.thread_id, child.link FROM threads child
        JOIN managed ON child.parent = managed.id AND child.link IS managed.link
    )
    UPDATE orchestration_v2_projection_threads
    SET interaction_mode = 'default',
        payload_json = CASE WHEN json_type(payload_json, '$.bot.brief') = 'text'
          THEN json_set(payload_json, '$.interactionMode', 'default')
          ELSE json_set(payload_json, '$.interactionMode', 'default', '$.botTask', json('true'))
        END
    WHERE thread_id IN (SELECT id FROM managed) AND deleted_at IS NULL AND json_valid(payload_json) AND (
      interaction_mode <> 'default' OR json_extract(payload_json, '$.interactionMode') IS NOT 'default'
      OR (json_type(payload_json, '$.bot.brief') IS NOT 'text' AND json_type(payload_json, '$.botTask') IS NOT 'true')
    )
  `;
  yield* sql`
    UPDATE scheduled_tasks SET interaction_mode = 'default'
    WHERE created_by = 'agent' AND interaction_mode = 'plan'
      AND json_valid(created_from_json)
      AND json_extract(created_from_json, '$.environmentId') IS NULL
      AND json_extract(created_from_json, '$.threadId') IN (
        SELECT thread_id FROM orchestration_v2_projection_threads
        WHERE json_valid(payload_json) AND deleted_at IS NULL AND
          (json_type(payload_json, '$.bot.brief') = 'text' OR json_type(payload_json, '$.botTask') = 'true')
      )
  `;
});
