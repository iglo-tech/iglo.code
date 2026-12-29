import type * as SqlClient from "effect/sql/SqlClient";

// Background work `backgroundWorkHoldsCompletion` holds a thread for, or a running native subagent.
export const backgroundWork = (sql: SqlClient.SqlClient) => sql`(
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
        WHERE (json_extract(task.value, '$.awaited') = 1
          OR json_extract(task.value, '$.kind') IN ('subagent', 'background_task'))
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads AS owner
            WHERE json_extract(task.value, '$.kind') = 'command'
              AND json_extract(task.value, '$.wakeRejectedByQuota.status') IN ('completed','failed','stopped')
              AND owner.thread_id = provider_thread.thread_id
              AND json_extract(owner.payload_json, '$.limitRecovery.autoResume') = 1
              AND (json_extract(owner.payload_json, '$.limitRecovery.live') = 'waiting'
                OR unixepoch(json_extract(owner.payload_json, '$.limitRecovery.resetAt'), 'subsec') > unixepoch('subsec'))
              AND json_extract(owner.payload_json, '$.limitRecovery.runId') = (
                SELECT CASE WHEN r.status = 'failed'
                  AND r.provider_thread_id = provider_thread.provider_thread_id
                  AND json_extract(r.payload_json, '$.startedAt') IS NOT NULL
                  THEN r.run_id END FROM orchestration_v2_projection_runs r
                WHERE r.thread_id = owner.thread_id AND r.status <> 'queued'
                ORDER BY r.ordinal DESC LIMIT 1
              )
          )
      )
  )
  -- Claude's background agents outlive their run without appearing in pendingBackgroundTasks.
  OR EXISTS (
    SELECT 1 FROM orchestration_v2_projection_subagents AS agent
      INDEXED BY orchestration_v2_projection_subagents_running_native_idx
    JOIN orchestration_v2_projection_threads AS owner ON owner.thread_id = agent.thread_id
    WHERE agent.origin = 'provider_native' AND agent.status = 'running'
      AND owner.deleted_at IS NULL AND owner.archived_at IS NULL
  )
)`;

export const activeAgentWork = (sql: SqlClient.SqlClient) => sql`(
  EXISTS (
    SELECT 1 FROM orchestration_v2_projection_runs
      INDEXED BY orchestration_v2_projection_runs_recovery_idx
    -- SQLite needs the index's own WHERE term to pick a partial index; the narrower IN does not count.
    WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
      AND status IN ('preparing', 'starting', 'running')
      AND CASE WHEN status = 'starting' AND json_valid(payload_json)
        THEN json_extract(payload_json, '$.startedAt') IS NOT NULL
          OR COALESCE(unixepoch(json_extract(payload_json, '$.delegateQuotaResetAt'), 'subsec')
            <= unixepoch('subsec'), 1)
        ELSE 1 END
  )
  OR ${backgroundWork(sql)}
)`;
