import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Keep historical modes on events and attempts. Repair only the policy for the next turn.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    WITH RECURSIVE scheduled AS MATERIALIZED (
      -- A later binding or even a first scheduled message alone does not establish ownership.
      SELECT r.aggregate_id AS worker, json_extract(s.created_from_json, '$.threadId') AS owner
      FROM orchestration_command_receipts r
      JOIN orchestration_v2_projection_messages m
        ON m.message_id = 'scheduled-task-message:' || substr(r.command_id, length('scheduled-task:') + 1)
        AND m.thread_id = r.aggregate_id AND m.role = 'user'
      JOIN scheduled_tasks s ON s.task_id = CASE WHEN json_valid(m.payload_json)
        THEN json_extract(m.payload_json, '$.scheduledTaskId') END
      WHERE r.command_id GLOB 'scheduled-task:*' AND r.command_type = 'thread.create'
        AND r.aggregate_kind = 'thread' AND r.status = 'accepted'
        AND s.created_by = 'agent' AND json_valid(s.created_from_json)
        AND json_extract(s.created_from_json, '$.environmentId') IS NULL
    ), threads AS MATERIALIZED (
      SELECT thread_id, json_extract(payload_json, '$.linkOrigin.sessionId') AS link,
        json_type(payload_json, '$.bot.brief') = 'text' OR
          json_type(payload_json, '$.botTask') = 'true' AS bot,
        CASE
          WHEN json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
            THEN json_extract(payload_json, '$.lineage.parentThreadId')
          WHEN scheduled.owner IS NOT NULL THEN scheduled.owner
          WHEN json_extract(payload_json, '$.creationSource') = 'mcp'
            THEN json_extract(payload_json, '$.launchedByThreadId')
        END AS parent
      FROM orchestration_v2_projection_threads LEFT JOIN scheduled ON scheduled.worker = thread_id
      WHERE json_valid(payload_json)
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
