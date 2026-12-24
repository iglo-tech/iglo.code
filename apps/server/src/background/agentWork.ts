import type * as SqlClient from "effect/sql/SqlClient";

// Background work `backgroundWorkHoldsCompletion` holds a thread for.
export const pendingBackgroundWork = (sql: SqlClient.SqlClient) => sql`
  EXISTS (
    SELECT 1 FROM orchestration_v2_projection_provider_threads AS provider_thread
      INDEXED BY orchestration_v2_projection_provider_threads_pending_tasks_idx
    WHERE (CASE WHEN json_valid(provider_thread.payload_json)
           THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
           ELSE 0 END)
      -- Recovery skips deleted threads, so their pending tasks are never cleared.
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads AS owner
        WHERE owner.thread_id = provider_thread.thread_id AND owner.deleted_at IS NOT NULL
      )
      AND EXISTS (
        SELECT 1 FROM json_each(
          CASE WHEN json_valid(provider_thread.payload_json)
          THEN provider_thread.payload_json ELSE '{}' END,
          '$.pendingBackgroundTasks'
        ) AS task
        WHERE json_extract(task.value, '$.awaited') = 1
          OR json_extract(task.value, '$.kind') IN ('subagent', 'background_task')
      )
  )
`;

export const activeAgentWork = (sql: SqlClient.SqlClient) => sql`(
  EXISTS (
    SELECT 1 FROM orchestration_v2_projection_runs
      INDEXED BY orchestration_v2_projection_runs_recovery_idx
    -- SQLite needs the index's own WHERE term to pick a partial index; the narrower IN does not count.
    WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
      AND status IN ('preparing', 'starting', 'running')
  )
  OR ${pendingBackgroundWork(sql)}
)`;
