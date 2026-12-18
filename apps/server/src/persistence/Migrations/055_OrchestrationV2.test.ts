import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationEntries, runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import ScheduleDispatchTargets from "./060_ScheduleDispatchTargets.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

layer("055_OrchestrationV2", (it) => {
  it.effect("adds upstream schema after the fork's released migration 60", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 60 });
      const history = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
      yield* sql`INSERT INTO scheduled_task_occurrences (id, task_id, project_id, target_json, started_at, status) VALUES ('fork-occurrence', 'schedule', 'project', '{}', '2026-10-07T00:00:00.000Z', 'pending')`;

      assert.deepStrictEqual(yield* runMigrations(), [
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
      ]);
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
        assert.deepStrictEqual(yield* runMigrations(), [
          [59, "ScheduledTaskDelivery"],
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
        ]);
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* sql`SELECT id, status FROM scheduled_task_occurrences`, [
          { id: "retained", status: "pending" },
        ]);
        assert.deepStrictEqual(
          yield* sql`SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id >= 59 ORDER BY migration_id`,
          [
            { migration_id: 59, name: "ScheduledTaskDelivery" },
            { migration_id: 60, name: "ScheduleDispatchTargets" },
            { migration_id: 61, name: "McpAppModelContext" },
            { migration_id: 62, name: "ThreadSnapshotWindowIndexes" },
            { migration_id: 63, name: "PullRequestReviewGuides" },
            { migration_id: 64, name: "ThreadFailureLookupIndex" },
            { migration_id: 65, name: "DropUnusedV1Projections" },
            { migration_id: 66, name: "CanonicalizeThreadPullRequestLinks" },
            { migration_id: 67, name: "CodexUsageNativeTurnIndex" },
            { migration_id: 68, name: "RepairClientSettlementTimestamps" },
            { migration_id: 69, name: "WebhookDedupe" },
            { migration_id: 70, name: "ShellStopRequestIndex" },
            { migration_id: 71, name: "ThreadMessageSearch" },
            { migration_id: 72, name: "PeerLinks" },
            { migration_id: 73, name: "PeerLinkFence" },
            { migration_id: 74, name: "WaitingLinkRequestIndex" },
            { migration_id: 75, name: "ActiveTurnItemIndexes" },
            { migration_id: 76, name: "ExcludeAttachmentPlaceholdersFromSearch" },
            { migration_id: 77, name: "SubagentDeliveryState" },
            { migration_id: 78, name: "ProjectionProjectsPinArchive" },
            { migration_id: 79, name: "RepairBooleanSettledOverride" },
            { migration_id: 80, name: "DropOrchestrationEventCorrelationIndex" },
            { migration_id: 81, name: "DelegatedRecoveryIndexes" },
            { migration_id: 82, name: "ScheduledTaskThreadMode" },
            { migration_id: 83, name: "ProjectionMessageSearchText" },
            { migration_id: 84, name: "TurnItemConversationIndex" },
            { migration_id: 85, name: "CommandReadIndexes" },
            { migration_id: 86, name: "LastExecutedRunIndex" },
            { migration_id: 87, name: "TurnItemCounts" },
            { migration_id: 88, name: "QueuedTurnInputIndex" },
            { migration_id: 89, name: "ProjectionProjectsCustomTitle" },
            { migration_id: 90, name: "TurnItemTypeStatusIndex" },
            { migration_id: 91, name: "ShellThreadReadIndexes" },
            { migration_id: 92, name: "AuthConnectDevices" },
            { migration_id: 93, name: "AuthConnectDeniedRequests" },
            { migration_id: 94, name: "QueuedTurnInputIndexJsonValid" },
            { migration_id: 95, name: "ProviderTurnAttemptIndex" },
            { migration_id: 96, name: "TurnItemMessageOrdinalIndex" },
            { migration_id: 97, name: "TurnItemInlineWorkOutput" },
            { migration_id: 98, name: "RepairStaleTitleRegeneration" },
            { migration_id: 99, name: "IssueTrackerBindings" },
            { migration_id: 100, name: "ActiveShellIndexIndexes" },
            { migration_id: 101, name: "BackgroundRecoveryIndexes" },
            { migration_id: 102, name: "TurnStartReadIndexes" },
            { migration_id: 103, name: "DelegatedTaskReadIndexes" },
            { migration_id: 104, name: "ThreadItemCounts" },
            { migration_id: 105, name: "PeerLinkSessionBinding" },
            { migration_id: 106, name: "IssueTrackerAdditionalScopes" },
            { migration_id: 107, name: "ProjectionProjectsTrackedFolders" },
            { migration_id: 108, name: "TaskFolders" },
            { migration_id: 109, name: "WorktreePathKeyIndex" },
            { migration_id: 110, name: "DeferredSlashCommandIndex" },
            { migration_id: 111, name: "AgentFeedback" },
            { migration_id: 112, name: "IssueTrackerAccounts" },
            { migration_id: 113, name: "Workflows" },
            { migration_id: 114, name: "SupersededRunAttemptIndex" },
            { migration_id: 115, name: "LayoutCommandApprovals" },
            { migration_id: 116, name: "WorkflowSkippedRuns" },
            { migration_id: 117, name: "WorkflowRunIndexes" },
            { migration_id: 118, name: "WorkflowRunTags" },
            { migration_id: 119, name: "ForkHistoryMembership" },
            { migration_id: 120, name: "WorkflowMailSender" },
            { migration_id: 121, name: "WorkflowPools" },
            { migration_id: 122, name: "WorkflowRunSubject" },
            { migration_id: 123, name: "PeerLinkReachabilityErrors" },
            { migration_id: 124, name: "AgentFeedbackErrorCode" },
            { migration_id: 125, name: "WorkflowOpenedRunReceipts" },
            { migration_id: 126, name: "WorkflowRunTagIndex" },
            { migration_id: 127, name: "PullRequestThreadIndex" },
            { migration_id: 128, name: "WorkflowRunReferenceLookup" },
            { migration_id: 129, name: "ScheduledTaskPendingOutcome" },
            { migration_id: 130, name: "ScheduledRunPromptIndex" },
            { migration_id: 131, name: "RunRestartContinuationIndex" },
            { migration_id: 132, name: "PendingSettleScripts" },
            { migration_id: 133, name: "CleanMessageSearchIndex" },
            { migration_id: 134, name: "WorkflowRunResultPreviews" },
            { migration_id: 135, name: "DropCommandReceiptSequenceIndex" },
            { migration_id: 136, name: "StripStoredToolOutputImageBytes" },
            { migration_id: 137, name: "RefreshLinkLabelSearchText" },
            { migration_id: 138, name: "ScheduledTaskGateScript" },
            { migration_id: 139, name: "DropUnusedNodeAndTurnItemIndexes" },
            { migration_id: 140, name: "EffectClaimIndex" },
            { migration_id: 141, name: "ActiveShellIndexDelegatedFrom" },
            { migration_id: 142, name: "TurnItemFoldPlanningIndexes" },
            { migration_id: 143, name: "LimitRecoveryWakeIndex" },
            { migration_id: 144, name: "PendingHandoffIndex" },
            { migration_id: 145, name: "ThreadWorktreeLookupIndex" },
            { migration_id: 146, name: "IssueThreadIndex" },
            { migration_id: 147, name: "ScheduledTaskSendMode" },
            { migration_id: 148, name: "SubagentResultTransferIndex" },
            { migration_id: 149, name: "EffectOutboxPruneIndex" },
            { migration_id: 150, name: "WorkflowStepThreadIndex" },
            { migration_id: 151, name: "HomeWidgets" },
            { migration_id: 152, name: "HomeWidgetInlineWorkOutput" },
            { migration_id: 153, name: "ActiveThreadGroupIndex" },
            { migration_id: 154, name: "WebhookTaskDueIndex" },
          ],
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

      assert.deepStrictEqual(yield* runMigrations(), [
        [57, "ScheduledTaskWebhooks"],
        [58, "WebhookRelayDeliveries"],
        [59, "ScheduledTaskDelivery"],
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
      ]);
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
      assert.deepStrictEqual(history, [
        { migration_id: 57, name: "ScheduledTaskWebhooks" },
        { migration_id: 58, name: "WebhookRelayDeliveries" },
        { migration_id: 59, name: "ScheduledTaskDelivery" },
        { migration_id: 60, name: "ScheduleDispatchTargets" },
        { migration_id: 61, name: "McpAppModelContext" },
        { migration_id: 62, name: "ThreadSnapshotWindowIndexes" },
        { migration_id: 63, name: "PullRequestReviewGuides" },
        { migration_id: 64, name: "ThreadFailureLookupIndex" },
        { migration_id: 65, name: "DropUnusedV1Projections" },
        { migration_id: 66, name: "CanonicalizeThreadPullRequestLinks" },
        { migration_id: 67, name: "CodexUsageNativeTurnIndex" },
        { migration_id: 68, name: "RepairClientSettlementTimestamps" },
        { migration_id: 69, name: "WebhookDedupe" },
        { migration_id: 70, name: "ShellStopRequestIndex" },
        { migration_id: 71, name: "ThreadMessageSearch" },
        { migration_id: 72, name: "PeerLinks" },
        { migration_id: 73, name: "PeerLinkFence" },
        { migration_id: 74, name: "WaitingLinkRequestIndex" },
        { migration_id: 75, name: "ActiveTurnItemIndexes" },
        { migration_id: 76, name: "ExcludeAttachmentPlaceholdersFromSearch" },
        { migration_id: 77, name: "SubagentDeliveryState" },
        { migration_id: 78, name: "ProjectionProjectsPinArchive" },
        { migration_id: 79, name: "RepairBooleanSettledOverride" },
        { migration_id: 80, name: "DropOrchestrationEventCorrelationIndex" },
        { migration_id: 81, name: "DelegatedRecoveryIndexes" },
        { migration_id: 82, name: "ScheduledTaskThreadMode" },
        { migration_id: 83, name: "ProjectionMessageSearchText" },
        { migration_id: 84, name: "TurnItemConversationIndex" },
        { migration_id: 85, name: "CommandReadIndexes" },
        { migration_id: 86, name: "LastExecutedRunIndex" },
        { migration_id: 87, name: "TurnItemCounts" },
        { migration_id: 88, name: "QueuedTurnInputIndex" },
        { migration_id: 89, name: "ProjectionProjectsCustomTitle" },
        { migration_id: 90, name: "TurnItemTypeStatusIndex" },
        { migration_id: 91, name: "ShellThreadReadIndexes" },
        { migration_id: 92, name: "AuthConnectDevices" },
        { migration_id: 93, name: "AuthConnectDeniedRequests" },
        { migration_id: 94, name: "QueuedTurnInputIndexJsonValid" },
        { migration_id: 95, name: "ProviderTurnAttemptIndex" },
        { migration_id: 96, name: "TurnItemMessageOrdinalIndex" },
        { migration_id: 97, name: "TurnItemInlineWorkOutput" },
        { migration_id: 98, name: "RepairStaleTitleRegeneration" },
        { migration_id: 99, name: "IssueTrackerBindings" },
        { migration_id: 100, name: "ActiveShellIndexIndexes" },
        { migration_id: 101, name: "BackgroundRecoveryIndexes" },
        { migration_id: 102, name: "TurnStartReadIndexes" },
        { migration_id: 103, name: "DelegatedTaskReadIndexes" },
        { migration_id: 104, name: "ThreadItemCounts" },
        { migration_id: 105, name: "PeerLinkSessionBinding" },
        { migration_id: 106, name: "IssueTrackerAdditionalScopes" },
        { migration_id: 107, name: "ProjectionProjectsTrackedFolders" },
        { migration_id: 108, name: "TaskFolders" },
        { migration_id: 109, name: "WorktreePathKeyIndex" },
        { migration_id: 110, name: "DeferredSlashCommandIndex" },
        { migration_id: 111, name: "AgentFeedback" },
        { migration_id: 112, name: "IssueTrackerAccounts" },
        { migration_id: 113, name: "Workflows" },
        { migration_id: 114, name: "SupersededRunAttemptIndex" },
        { migration_id: 115, name: "LayoutCommandApprovals" },
        { migration_id: 116, name: "WorkflowSkippedRuns" },
        { migration_id: 117, name: "WorkflowRunIndexes" },
        { migration_id: 118, name: "WorkflowRunTags" },
        { migration_id: 119, name: "ForkHistoryMembership" },
        { migration_id: 120, name: "WorkflowMailSender" },
        { migration_id: 121, name: "WorkflowPools" },
        { migration_id: 122, name: "WorkflowRunSubject" },
        { migration_id: 123, name: "PeerLinkReachabilityErrors" },
        { migration_id: 124, name: "AgentFeedbackErrorCode" },
        { migration_id: 125, name: "WorkflowOpenedRunReceipts" },
        { migration_id: 126, name: "WorkflowRunTagIndex" },
        { migration_id: 127, name: "PullRequestThreadIndex" },
        { migration_id: 128, name: "WorkflowRunReferenceLookup" },
        { migration_id: 129, name: "ScheduledTaskPendingOutcome" },
        { migration_id: 130, name: "ScheduledRunPromptIndex" },
        { migration_id: 131, name: "RunRestartContinuationIndex" },
        { migration_id: 132, name: "PendingSettleScripts" },
        { migration_id: 133, name: "CleanMessageSearchIndex" },
        { migration_id: 134, name: "WorkflowRunResultPreviews" },
        { migration_id: 135, name: "DropCommandReceiptSequenceIndex" },
        { migration_id: 136, name: "StripStoredToolOutputImageBytes" },
        { migration_id: 137, name: "RefreshLinkLabelSearchText" },
        { migration_id: 138, name: "ScheduledTaskGateScript" },
        { migration_id: 139, name: "DropUnusedNodeAndTurnItemIndexes" },
        { migration_id: 140, name: "EffectClaimIndex" },
        { migration_id: 141, name: "ActiveShellIndexDelegatedFrom" },
        { migration_id: 142, name: "TurnItemFoldPlanningIndexes" },
        { migration_id: 143, name: "LimitRecoveryWakeIndex" },
        { migration_id: 144, name: "PendingHandoffIndex" },
        { migration_id: 145, name: "ThreadWorktreeLookupIndex" },
        { migration_id: 146, name: "IssueThreadIndex" },
        { migration_id: 147, name: "ScheduledTaskSendMode" },
        { migration_id: 148, name: "SubagentResultTransferIndex" },
        { migration_id: 149, name: "EffectOutboxPruneIndex" },
        { migration_id: 150, name: "WorkflowStepThreadIndex" },
        { migration_id: 151, name: "HomeWidgets" },
        { migration_id: 152, name: "HomeWidgetInlineWorkOutput" },
        { migration_id: 153, name: "ActiveThreadGroupIndex" },
        { migration_id: 154, name: "WebhookTaskDueIndex" },
      ]);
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

  it.effect("upgrades released schema 53 through the latest migrations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 53 });

      const executed = yield* runMigrations();
      assert.deepStrictEqual(executed, [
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
      ]);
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
      assert.deepStrictEqual(migrations, [
        { migration_id: 48, name: "ProjectionThreadBranchPullRequest" },
        { migration_id: 49, name: "ProjectionThreadsActiveOrderKey" },
        { migration_id: 50, name: "ProjectionThreadPullRequests" },
        { migration_id: 51, name: "ProjectionThreadMessageContext" },
        { migration_id: 52, name: "ProjectionThreadTitleState" },
        { migration_id: 53, name: "PullRequestFilesViewed" },
        { migration_id: 54, name: "ProjectionThreadsAutoSettleDisabledAt" },
        { migration_id: 55, name: "OrchestrationV2" },
        { migration_id: 56, name: "RemoveRedundantProjectionIndexes" },
        { migration_id: 57, name: "ScheduledTaskWebhooks" },
        { migration_id: 58, name: "WebhookRelayDeliveries" },
        { migration_id: 59, name: "ScheduledTaskDelivery" },
        { migration_id: 60, name: "ScheduleDispatchTargets" },
        { migration_id: 61, name: "McpAppModelContext" },
        { migration_id: 62, name: "ThreadSnapshotWindowIndexes" },
        { migration_id: 63, name: "PullRequestReviewGuides" },
        { migration_id: 64, name: "ThreadFailureLookupIndex" },
        { migration_id: 65, name: "DropUnusedV1Projections" },
        { migration_id: 66, name: "CanonicalizeThreadPullRequestLinks" },
        { migration_id: 67, name: "CodexUsageNativeTurnIndex" },
        { migration_id: 68, name: "RepairClientSettlementTimestamps" },
        { migration_id: 69, name: "WebhookDedupe" },
        { migration_id: 70, name: "ShellStopRequestIndex" },
        { migration_id: 71, name: "ThreadMessageSearch" },
        { migration_id: 72, name: "PeerLinks" },
        { migration_id: 73, name: "PeerLinkFence" },
        { migration_id: 74, name: "WaitingLinkRequestIndex" },
        { migration_id: 75, name: "ActiveTurnItemIndexes" },
        { migration_id: 76, name: "ExcludeAttachmentPlaceholdersFromSearch" },
        { migration_id: 77, name: "SubagentDeliveryState" },
        { migration_id: 78, name: "ProjectionProjectsPinArchive" },
        { migration_id: 79, name: "RepairBooleanSettledOverride" },
        { migration_id: 80, name: "DropOrchestrationEventCorrelationIndex" },
        { migration_id: 81, name: "DelegatedRecoveryIndexes" },
        { migration_id: 82, name: "ScheduledTaskThreadMode" },
        { migration_id: 83, name: "ProjectionMessageSearchText" },
        { migration_id: 84, name: "TurnItemConversationIndex" },
        { migration_id: 85, name: "CommandReadIndexes" },
        { migration_id: 86, name: "LastExecutedRunIndex" },
        { migration_id: 87, name: "TurnItemCounts" },
        { migration_id: 88, name: "QueuedTurnInputIndex" },
        { migration_id: 89, name: "ProjectionProjectsCustomTitle" },
        { migration_id: 90, name: "TurnItemTypeStatusIndex" },
        { migration_id: 91, name: "ShellThreadReadIndexes" },
        { migration_id: 92, name: "AuthConnectDevices" },
        { migration_id: 93, name: "AuthConnectDeniedRequests" },
        { migration_id: 94, name: "QueuedTurnInputIndexJsonValid" },
        { migration_id: 95, name: "ProviderTurnAttemptIndex" },
        { migration_id: 96, name: "TurnItemMessageOrdinalIndex" },
        { migration_id: 97, name: "TurnItemInlineWorkOutput" },
        { migration_id: 98, name: "RepairStaleTitleRegeneration" },
        { migration_id: 99, name: "IssueTrackerBindings" },
        { migration_id: 100, name: "ActiveShellIndexIndexes" },
        { migration_id: 101, name: "BackgroundRecoveryIndexes" },
        { migration_id: 102, name: "TurnStartReadIndexes" },
        { migration_id: 103, name: "DelegatedTaskReadIndexes" },
        { migration_id: 104, name: "ThreadItemCounts" },
        { migration_id: 105, name: "PeerLinkSessionBinding" },
        { migration_id: 106, name: "IssueTrackerAdditionalScopes" },
        { migration_id: 107, name: "ProjectionProjectsTrackedFolders" },
        { migration_id: 108, name: "TaskFolders" },
        { migration_id: 109, name: "WorktreePathKeyIndex" },
        { migration_id: 110, name: "DeferredSlashCommandIndex" },
        { migration_id: 111, name: "AgentFeedback" },
        { migration_id: 112, name: "IssueTrackerAccounts" },
        { migration_id: 113, name: "Workflows" },
        { migration_id: 114, name: "SupersededRunAttemptIndex" },
        { migration_id: 115, name: "LayoutCommandApprovals" },
        { migration_id: 116, name: "WorkflowSkippedRuns" },
        { migration_id: 117, name: "WorkflowRunIndexes" },
        { migration_id: 118, name: "WorkflowRunTags" },
        { migration_id: 119, name: "ForkHistoryMembership" },
        { migration_id: 120, name: "WorkflowMailSender" },
        { migration_id: 121, name: "WorkflowPools" },
        { migration_id: 122, name: "WorkflowRunSubject" },
        { migration_id: 123, name: "PeerLinkReachabilityErrors" },
        { migration_id: 124, name: "AgentFeedbackErrorCode" },
        { migration_id: 125, name: "WorkflowOpenedRunReceipts" },
        { migration_id: 126, name: "WorkflowRunTagIndex" },
        { migration_id: 127, name: "PullRequestThreadIndex" },
        { migration_id: 128, name: "WorkflowRunReferenceLookup" },
        { migration_id: 129, name: "ScheduledTaskPendingOutcome" },
        { migration_id: 130, name: "ScheduledRunPromptIndex" },
        { migration_id: 131, name: "RunRestartContinuationIndex" },
        { migration_id: 132, name: "PendingSettleScripts" },
        { migration_id: 133, name: "CleanMessageSearchIndex" },
        { migration_id: 134, name: "WorkflowRunResultPreviews" },
        { migration_id: 135, name: "DropCommandReceiptSequenceIndex" },
        { migration_id: 136, name: "StripStoredToolOutputImageBytes" },
        { migration_id: 137, name: "RefreshLinkLabelSearchText" },
        { migration_id: 138, name: "ScheduledTaskGateScript" },
        { migration_id: 139, name: "DropUnusedNodeAndTurnItemIndexes" },
        { migration_id: 140, name: "EffectClaimIndex" },
        { migration_id: 141, name: "ActiveShellIndexDelegatedFrom" },
        { migration_id: 142, name: "TurnItemFoldPlanningIndexes" },
        { migration_id: 143, name: "LimitRecoveryWakeIndex" },
        { migration_id: 144, name: "PendingHandoffIndex" },
        { migration_id: 145, name: "ThreadWorktreeLookupIndex" },
        { migration_id: 146, name: "IssueThreadIndex" },
        { migration_id: 147, name: "ScheduledTaskSendMode" },
        { migration_id: 148, name: "SubagentResultTransferIndex" },
        { migration_id: 149, name: "EffectOutboxPruneIndex" },
        { migration_id: 150, name: "WorkflowStepThreadIndex" },
        { migration_id: 151, name: "HomeWidgets" },
        { migration_id: 152, name: "HomeWidgetInlineWorkOutput" },
        { migration_id: 153, name: "ActiveThreadGroupIndex" },
        { migration_id: 154, name: "WebhookTaskDueIndex" },
      ]);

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
