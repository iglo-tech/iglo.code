import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationEntries, migrationManifest, runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import ScheduleDispatchTargets from "./060_ScheduleDispatchTargets.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const migrationsFrom = (firstId: number) => migrationManifest.filter(([id]) => id >= firstId);
const ledgerFrom = (firstId: number) =>
  migrationsFrom(firstId).map(([migration_id, name]) => ({ migration_id, name }));

// Databases record these pairs and the migrator skips recorded ids, so a released migration keeps
// its id and name. Newer migrations need no entry for the tests to pass.
const RELEASED_MIGRATIONS = [
  [48, "ProjectionThreadBranchPullRequest"],
  [49, "ProjectionThreadsActiveOrderKey"],
  [50, "ProjectionThreadPullRequests"],
  [51, "ProjectionThreadMessageContext"],
  [52, "ProjectionThreadTitleState"],
  [53, "PullRequestFilesViewed"],
  [54, "ProjectionThreadsAutoSettleDisabledAt"],
  [55, "OrchestrationV2"],
  [56, "RemoveRedundantProjectionIndexes"],
  [57, "ScheduledTaskWebhooks"],
  [58, "WebhookRelayDeliveries"],
  [59, "ScheduledTaskDelivery"],
  [60, "ScheduleDispatchTargets"],
  [61, "McpAppModelContext"],
  [62, "ThreadSnapshotWindowIndexes"],
  [63, "PullRequestReviewGuides"],
  [64, "ThreadFailureLookupIndex"],
  [65, "DropUnusedV1Projections"],
  [66, "CanonicalizeThreadPullRequestLinks"],
  [67, "CodexUsageNativeTurnIndex"],
  [68, "RepairClientSettlementTimestamps"],
  [69, "WebhookDedupe"],
  [70, "ShellStopRequestIndex"],
  [71, "ThreadMessageSearch"],
  [72, "PeerLinks"],
  [73, "PeerLinkFence"],
  [74, "WaitingLinkRequestIndex"],
  [75, "ActiveTurnItemIndexes"],
  [76, "ExcludeAttachmentPlaceholdersFromSearch"],
  [77, "SubagentDeliveryState"],
  [78, "ProjectionProjectsPinArchive"],
  [79, "RepairBooleanSettledOverride"],
  [80, "DropOrchestrationEventCorrelationIndex"],
  [81, "DelegatedRecoveryIndexes"],
  [82, "ScheduledTaskThreadMode"],
  [83, "ProjectionMessageSearchText"],
  [84, "TurnItemConversationIndex"],
  [85, "CommandReadIndexes"],
  [86, "LastExecutedRunIndex"],
  [87, "TurnItemCounts"],
  [88, "QueuedTurnInputIndex"],
  [89, "ProjectionProjectsCustomTitle"],
  [90, "TurnItemTypeStatusIndex"],
  [91, "ShellThreadReadIndexes"],
  [92, "AuthConnectDevices"],
  [93, "AuthConnectDeniedRequests"],
  [94, "QueuedTurnInputIndexJsonValid"],
  [95, "ProviderTurnAttemptIndex"],
  [96, "TurnItemMessageOrdinalIndex"],
  [97, "TurnItemInlineWorkOutput"],
  [98, "RepairStaleTitleRegeneration"],
  [99, "IssueTrackerBindings"],
  [100, "ActiveShellIndexIndexes"],
  [101, "BackgroundRecoveryIndexes"],
  [102, "TurnStartReadIndexes"],
  [103, "DelegatedTaskReadIndexes"],
  [104, "ThreadItemCounts"],
  [105, "PeerLinkSessionBinding"],
  [106, "IssueTrackerAdditionalScopes"],
  [107, "ProjectionProjectsTrackedFolders"],
  [108, "TaskFolders"],
  [109, "WorktreePathKeyIndex"],
  [110, "DeferredSlashCommandIndex"],
  [111, "AgentFeedback"],
  [112, "IssueTrackerAccounts"],
  [113, "Workflows"],
  [114, "SupersededRunAttemptIndex"],
  [115, "LayoutCommandApprovals"],
  [116, "WorkflowSkippedRuns"],
  [117, "WorkflowRunIndexes"],
  [118, "WorkflowRunTags"],
  [119, "ForkHistoryMembership"],
  [120, "WorkflowMailSender"],
  [121, "WorkflowPools"],
  [122, "WorkflowRunSubject"],
  [123, "PeerLinkReachabilityErrors"],
  [124, "AgentFeedbackErrorCode"],
  [125, "WorkflowOpenedRunReceipts"],
  [126, "WorkflowRunTagIndex"],
  [127, "PullRequestThreadIndex"],
  [128, "WorkflowRunReferenceLookup"],
  [129, "ScheduledTaskPendingOutcome"],
  [130, "ScheduledRunPromptIndex"],
  [131, "RunRestartContinuationIndex"],
  [132, "PendingSettleScripts"],
  [133, "CleanMessageSearchIndex"],
  [134, "WorkflowRunResultPreviews"],
  [135, "DropCommandReceiptSequenceIndex"],
  [136, "StripStoredToolOutputImageBytes"],
  [137, "RefreshLinkLabelSearchText"],
  [138, "ScheduledTaskGateScript"],
  [139, "DropUnusedNodeAndTurnItemIndexes"],
  [140, "EffectClaimIndex"],
  [141, "ActiveShellIndexDelegatedFrom"],
  [142, "TurnItemFoldPlanningIndexes"],
  [143, "LimitRecoveryWakeIndex"],
  [144, "PendingHandoffIndex"],
  [145, "ThreadWorktreeLookupIndex"],
  [146, "IssueThreadIndex"],
  [147, "ScheduledTaskSendMode"],
  [148, "SubagentResultTransferIndex"],
  [149, "EffectOutboxPruneIndex"],
  [150, "WorkflowStepThreadIndex"],
  [151, "HomeWidgets"],
  [152, "HomeWidgetInlineWorkOutput"],
  [153, "ActiveThreadGroupIndex"],
  [154, "WebhookTaskDueIndex"],
  [155, "GuestShareLookupIndex"],
  [156, "RunUpdatedEventIndex"],
  [157, "WorkflowRunsByWorkflowIndex"],
  [158, "WorkflowExpiryIndexes"],
  [159, "WorkflowRunningStepIndex"],
  [160, "FreshContextRunIndex"],
  [161, "WorkflowRunsParentWaitIndex"],
  [162, "LiveRunForkIndex"],
  [163, "ProjectSettledThreadsIndex"],
  [164, "TimelineHistoryReadIndexes"],
  [165, "LegacyCommandReceiptsIndex"],
  [166, "ThreadMessageCjkSearch"],
  [167, "ProviderThreadNativeIdIndex"],
  [168, "ProviderTurnUsageIndex"],
  [169, "PendingMergeBackTransferIndex"],
  [170, "RemoteDelegatedTaskIndex"],
  [171, "TurnPlanningIndexes"],
  [172, "LiveWindowReadIndexes"],
  [173, "TaskFolderBaseBranch"],
  [174, "DeletedThreadWorktreeIndex"],
  [175, "PullRequestWatchCandidateIndex"],
  [176, "RemoteResultIndex"],
  [177, "WorkflowRunOriginProject"],
  [178, "DeletedThreadIndex"],
  [179, "RunProviderInstanceIndex"],
  [180, "WorkflowStepThreadIndexes"],
  [181, "ProviderAutoUpdateReleases"],
  [182, "ScheduledTaskCreatedFrom"],
  [183, "ContextHandoffWindowIndex"],
  [184, "ScopedMessageSearchThreadTriggers"],
  [185, "RefreshEscapeSearchText"],
  [186, "WorkflowStepMessage"],
  [187, "DeletedThreadCleanupClaims"],
  [188, "LatestAuthoredMessageIndex"],
  [189, "FewerEventIndexWrites"],
  [190, "ResumingMessageIndex"],
  [191, "RunningNativeSubagentIndex"],
  [192, "RefreshMultilineInlineCodeSearchText"],
  [193, "SharedSessionSubagentIndexes"],
  [194, "LaunchNotices"],
  [195, "ShellLaunchOwners"],
  [196, "DefaultBotInteractionMode"],
  [197, "LaunchNoticeSourceRun"],
  [198, "SubagentThreadIndex"],
  [199, "RunInstanceExecutionOrder"],
  [200, "FewerTurnItemIndexes"],
] as const;

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

layer("055_OrchestrationV2", (it) => {
  it.effect("adds upstream schema after the fork's released migration 60", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 60 });
      const history = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
      yield* sql`INSERT INTO scheduled_task_occurrences (id, task_id, project_id, target_json, started_at, status) VALUES ('fork-occurrence', 'schedule', 'project', '{}', '2026-10-07T00:00:00.000Z', 'pending')`;

      assert.deepStrictEqual(yield* runMigrations(), migrationsFrom(61));
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM effect_sql_migrations WHERE migration_id <= 60 ORDER BY migration_id`,
        history,
      );
      assert.deepStrictEqual(yield* sql`SELECT id, status FROM scheduled_task_occurrences`, [
        { id: "fork-occurrence", status: "pending" },
      ]);
      yield* sql`INSERT INTO mcp_app_model_context (thread_id, item_id, server, tool, text, updated_at) VALUES ('thread', 'item', 'server', 'tool', 'retained context', '2026-10-09')`;
      assert.deepStrictEqual(yield* sql`SELECT text FROM mcp_app_model_context`, [
        { text: "retained context" },
      ]);
      const indexes = yield* sql<{
        readonly name: string;
      }>`SELECT name FROM sqlite_master WHERE type = 'index'`;
      assert.ok(
        indexes.some(
          ({ name }) => name === "orchestration_v2_projection_turn_items_user_message_idx",
        ),
      );
      assert.ok(indexes.some(({ name }) => name === "orchestration_v2_projection_nodes_live_idx"));
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([false, true])(
    "upgrades plugin migration 59 without losing occurrences, injected failure=%s",
    (injectFailure) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 58 });
        yield* ScheduleDispatchTargets;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (59, 'ScheduleDispatchTargets')`;
        yield* sql`INSERT INTO scheduled_task_occurrences (id, task_id, project_id, target_json, started_at, status) VALUES ('retained', 'schedule', 'project', '{}', '2026-10-07T00:00:00.000Z', 'pending')`;
        if (injectFailure) {
          yield* sql`CREATE TRIGGER reject_delivery_migration BEFORE INSERT ON effect_sql_migrations WHEN NEW.name = 'ScheduledTaskDelivery' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`;
          assert.ok(Exit.isFailure(yield* Effect.exit(runMigrations())));
          assert.deepStrictEqual(
            yield* sql`SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id = 59`,
            [{ migration_id: 59, name: "ScheduleDispatchTargets" }],
          );
          const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
          assert.ok(!columns.some(({ name }) => name === "last_delivery"));
          yield* sql`DROP TRIGGER reject_delivery_migration`;
        }
        assert.deepStrictEqual(
          yield* runMigrations(),
          migrationsFrom(59).filter(([id]) => id !== 60),
        );
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* sql`SELECT id, status FROM scheduled_task_occurrences`, [
          { id: "retained", status: "pending" },
        ]);
        assert.deepStrictEqual(
          yield* sql`SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id >= 59 ORDER BY migration_id`,
          ledgerFrom(59),
        );
        const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
        assert.ok(columns.some(({ name }) => name === "last_delivery"));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("preserves plugin occurrences when reconciling the former migration 57", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 56 });
      yield* ScheduleDispatchTargets;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (57, 'ScheduleDispatchTargets')`;
      yield* sql`INSERT INTO scheduled_task_occurrences (id, task_id, project_id, target_json, started_at, status) VALUES ('owned-occurrence', 'schedule', 'project', '{}', '2026-10-07T00:00:00.000Z', 'pending')`;

      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationsFrom(57).filter(([id]) => id !== 60),
      );
      assert.deepStrictEqual(yield* runMigrations(), []);
      const occurrences = yield* sql`SELECT id, status FROM scheduled_task_occurrences`;
      assert.deepStrictEqual(occurrences, [{ id: "owned-occurrence", status: "pending" }]);
      const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
      assert.ok(columns.some(({ name }) => name === "dispatch_target_json"));
      assert.ok(columns.some(({ name }) => name === "last_delivery"));
      assert.ok(columns.some(({ name }) => name === "webhook_token"));
      assert.ok(columns.some(({ name }) => name === "webhook_secret"));
      const history =
        yield* sql`SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id >= 57 ORDER BY migration_id`;
      assert.deepStrictEqual(history, ledgerFrom(57));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps released migrations contiguous", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(
        migrationEntries.map(([id]) => id),
        migrationEntries.map((_, index) => index + 1),
      );
    }),
  );

  it.effect("keeps the id and name of every released migration", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(
        migrationsFrom(RELEASED_MIGRATIONS[0][0]).slice(0, RELEASED_MIGRATIONS.length),
        [...RELEASED_MIGRATIONS],
      );
    }),
  );

  it.effect("upgrades released schema 53 through the latest migrations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 53 });

      const executed = yield* runMigrations();
      assert.deepStrictEqual(executed, migrationsFrom(54));
      assert.deepStrictEqual(yield* runMigrations(), []);

      const migrations = yield* sql<{
        readonly migration_id: number;
        readonly name: string;
      }>`
        SELECT migration_id, name
        FROM effect_sql_migrations
        WHERE migration_id >= 48
        ORDER BY migration_id
      `;
      assert.deepStrictEqual(migrations, ledgerFrom(48));

      const tables = yield* sql<{ readonly name: string }>`
        SELECT name
        FROM sqlite_master
        WHERE type = 'table'
          AND name IN (
            'orchestration_v2_projection_threads',
            'orchestration_v2_projection_subagents',
            'orchestration_v2_effect_outbox',
            'orchestration_v2_turn_item_positions',
            'orchestration_v2_projection_metadata',
            'orchestration_v2_projection_provider_session_bindings',
            'orchestration_v2_thread_launch_workflows',
            'orchestration_v2_legacy_imports',
            'scheduled_tasks'
          )
        ORDER BY name
      `;
      assert.deepStrictEqual(
        tables.map(({ name }) => name),
        [
          "orchestration_v2_effect_outbox",
          "orchestration_v2_legacy_imports",
          "orchestration_v2_projection_metadata",
          "orchestration_v2_projection_provider_session_bindings",
          "orchestration_v2_projection_subagents",
          "orchestration_v2_projection_threads",
          "orchestration_v2_thread_launch_workflows",
          "orchestration_v2_turn_item_positions",
          "scheduled_tasks",
        ],
      );

      const eventColumns = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(orchestration_events)
      `;
      const receiptColumns = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(orchestration_command_receipts)
      `;
      const threadColumns = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(orchestration_v2_projection_threads)
      `;
      const subagentColumns = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(orchestration_v2_projection_subagents)
      `;
      assert.ok(eventColumns.some(({ name }) => name === "application_event_version"));
      assert.ok(receiptColumns.some(({ name }) => name === "command_type"));
      assert.ok(threadColumns.some(({ name }) => name === "provider_instance_id"));
      assert.ok(subagentColumns.some(({ name }) => name === "driver"));
      assert.ok(subagentColumns.some(({ name }) => name === "provider_instance_id"));

      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name
        FROM sqlite_master
        WHERE type = 'index'
          AND name IN (
            'idx_orchestration_events_application_high_water',
            'orchestration_events_v2_created_threads_idx',
            'orchestration_v2_projection_turn_items_shell_pending_idx'
          )
        ORDER BY name
      `;
      assert.deepStrictEqual(
        indexes.map(({ name }) => name),
        [
          "idx_orchestration_events_application_high_water",
          "orchestration_events_v2_created_threads_idx",
          "orchestration_v2_projection_turn_items_shell_pending_idx",
        ],
      );
    }),
  );
});

it.effect("indexes batched Codex native turns without discarding duplicate candidates", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 64 });
    for (const [id, driver, nativeId] of [
      ["match", "codex", "requested"],
      ["duplicate", "codex", "requested"],
      ["second", "codex", "requested-second"],
      ["other-provider", "claudeAgent", "requested"],
      ["unrelated", "codex", "unrelated"],
    ] as const) {
      yield* sql`INSERT INTO orchestration_v2_projection_run_attempts ${sql.insert({
        attempt_id: `attempt-${id}`,
        thread_id: `thread-${id}`,
        run_id: `run-${id}`,
        attempt_ordinal: 1,
        root_node_id: `node-${id}`,
        provider: driver,
        provider_thread_id: `provider-thread-${id}`,
        status: "completed",
        payload_json: "{}",
      })}`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns ${sql.insert({
        provider_turn_id: `turn-${id}`,
        thread_id: `thread-${id}`,
        provider_thread_id: `provider-thread-${id}`,
        node_id: `node-${id}`,
        run_attempt_id: `attempt-${id}`,
        ordinal: 1,
        status: "completed",
        payload_json: encodeJson({ nativeTurnRef: { driver, nativeId, strength: "strong" } }),
      })}`;
    }
    const lookup = sql<{ readonly provider_turn_id: string }>`
      SELECT turn.provider_turn_id
      FROM orchestration_v2_projection_provider_turns AS turn
      JOIN orchestration_v2_projection_run_attempts AS attempt
        ON attempt.attempt_id = turn.run_attempt_id
        AND attempt.thread_id = turn.thread_id
        AND attempt.provider_thread_id = turn.provider_thread_id
      WHERE json_extract(turn.payload_json, '$.nativeTurnRef.driver') = 'codex'
        AND json_extract(turn.payload_json, '$.nativeTurnRef.nativeId') IN (
          SELECT value FROM json_each(${encodeJson(["requested", "requested-second", "missing"])})
        )
    `;
    const before = (yield* lookup).map((row) => row.provider_turn_id).toSorted();
    assert.deepStrictEqual(before, ["turn-duplicate", "turn-match", "turn-second"]);
    yield* runMigrations();
    assert.deepStrictEqual((yield* lookup).map((row) => row.provider_turn_id).toSorted(), before);

    const [statement, parameters] = lookup.compile();
    const plan = yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${statement}`,
      parameters,
    );
    assert.isTrue(
      plan.some(({ detail }) =>
        /SEARCH turn USING INDEX orchestration_v2_provider_turns_codex_native_id_idx\b/.test(
          detail,
        ),
      ),
      plan.map(({ detail }) => detail).join("\n"),
    );
    assert.isFalse(plan.some(({ detail }) => /SCAN turn\b/.test(detail)));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
