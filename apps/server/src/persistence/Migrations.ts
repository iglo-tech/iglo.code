import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as CliError from "effect/cli/CliError";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
  formatDatabaseMigrationProgress,
} from "@t3tools/shared/databaseMigrationLog";
import {
  reconciledV2PreviewHistory,
  reconcileV2PreviewMigration,
} from "./reconcileV2PreviewMigration.ts";

export const migrationEntries = [
  [1, "OrchestrationEvents", () => import("./Migrations/001_OrchestrationEvents.ts")],
  [
    2,
    "OrchestrationCommandReceipts",
    () => import("./Migrations/002_OrchestrationCommandReceipts.ts"),
  ],
  [3, "CheckpointDiffBlobs", () => import("./Migrations/003_CheckpointDiffBlobs.ts")],
  [4, "ProviderSessionRuntime", () => import("./Migrations/004_ProviderSessionRuntime.ts")],
  [5, "Projections", () => import("./Migrations/005_Projections.ts")],
  [
    6,
    "ProjectionThreadSessionRuntimeModeColumns",
    () => import("./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts"),
  ],
  [
    7,
    "ProjectionThreadMessageAttachments",
    () => import("./Migrations/007_ProjectionThreadMessageAttachments.ts"),
  ],
  [
    8,
    "ProjectionThreadActivitySequence",
    () => import("./Migrations/008_ProjectionThreadActivitySequence.ts"),
  ],
  [9, "ProviderSessionRuntimeMode", () => import("./Migrations/009_ProviderSessionRuntimeMode.ts")],
  [
    10,
    "ProjectionThreadsRuntimeMode",
    () => import("./Migrations/010_ProjectionThreadsRuntimeMode.ts"),
  ],
  [
    11,
    "OrchestrationThreadCreatedRuntimeMode",
    () => import("./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts"),
  ],
  [
    12,
    "ProjectionThreadsInteractionMode",
    () => import("./Migrations/012_ProjectionThreadsInteractionMode.ts"),
  ],
  [
    13,
    "ProjectionThreadProposedPlans",
    () => import("./Migrations/013_ProjectionThreadProposedPlans.ts"),
  ],
  [
    14,
    "ProjectionThreadProposedPlanImplementation",
    () => import("./Migrations/014_ProjectionThreadProposedPlanImplementation.ts"),
  ],
  [
    15,
    "ProjectionTurnsSourceProposedPlan",
    () => import("./Migrations/015_ProjectionTurnsSourceProposedPlan.ts"),
  ],
  [
    16,
    "CanonicalizeModelSelections",
    () => import("./Migrations/016_CanonicalizeModelSelections.ts"),
  ],
  [
    17,
    "ProjectionThreadsArchivedAt",
    () => import("./Migrations/017_ProjectionThreadsArchivedAt.ts"),
  ],
  [
    18,
    "ProjectionThreadsArchivedAtIndex",
    () => import("./Migrations/018_ProjectionThreadsArchivedAtIndex.ts"),
  ],
  [
    19,
    "ProjectionSnapshotLookupIndexes",
    () => import("./Migrations/019_ProjectionSnapshotLookupIndexes.ts"),
  ],
  [20, "AuthAccessManagement", () => import("./Migrations/020_AuthAccessManagement.ts")],
  [21, "AuthSessionClientMetadata", () => import("./Migrations/021_AuthSessionClientMetadata.ts")],
  [
    22,
    "AuthSessionLastConnectedAt",
    () => import("./Migrations/022_AuthSessionLastConnectedAt.ts"),
  ],
  [
    23,
    "ProjectionThreadShellSummary",
    () => import("./Migrations/023_ProjectionThreadShellSummary.ts"),
  ],
  [
    24,
    "BackfillProjectionThreadShellSummary",
    () => import("./Migrations/024_BackfillProjectionThreadShellSummary.ts"),
  ],
  [
    25,
    "CleanupInvalidProjectionPendingApprovals",
    () => import("./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts"),
  ],
  [
    26,
    "CanonicalizeModelSelectionOptions",
    () => import("./Migrations/026_CanonicalizeModelSelectionOptions.ts"),
  ],
  [
    27,
    "ProviderSessionRuntimeInstanceId",
    () => import("./Migrations/027_ProviderSessionRuntimeInstanceId.ts"),
  ],
  [
    28,
    "ProjectionThreadSessionInstanceId",
    () => import("./Migrations/028_ProjectionThreadSessionInstanceId.ts"),
  ],
  [
    29,
    "ProjectionThreadDetailOrderingIndexes",
    () => import("./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts"),
  ],
  [
    30,
    "ProjectionThreadShellArchiveIndexes",
    () => import("./Migrations/030_ProjectionThreadShellArchiveIndexes.ts"),
  ],
  [31, "AuthAuthorizationScopes", () => import("./Migrations/031_AuthAuthorizationScopes.ts")],
  [
    32,
    "AuthPairingProofKeyThumbprint",
    () => import("./Migrations/032_AuthPairingProofKeyThumbprint.ts"),
  ],
  [33, "ProjectionThreadsSettled", () => import("./Migrations/033_ProjectionThreadsSettled.ts")],
  [34, "ProjectionThreadsSnoozed", () => import("./Migrations/034_ProjectionThreadsSnoozed.ts")],
  [
    35,
    "ProjectionThreadTitleRegeneration",
    () => import("./Migrations/035_ProjectionThreadTitleRegeneration.ts"),
  ],
  [36, "ProjectionThreadsPinned", () => import("./Migrations/036_ProjectionThreadsPinned.ts")],
  [
    37,
    "ProjectionTurnsKeysetIndex",
    () => import("./Migrations/037_ProjectionTurnsKeysetIndex.ts"),
  ],
  [
    38,
    "ProjectionThreadsPinOrderKey",
    () => import("./Migrations/038_ProjectionThreadsPinOrderKey.ts"),
  ],
  [
    39,
    "ProjectionProjectsDefaultThreadEnvMode",
    () => import("./Migrations/039_ProjectionProjectsDefaultThreadEnvMode.ts"),
  ],
  [
    40,
    "ProjectionProjectFaviconPath",
    () => import("./Migrations/040_ProjectionProjectFaviconPath.ts"),
  ],
  [
    41,
    "AuthSessionClientConnection",
    () => import("./Migrations/041_AuthSessionClientConnection.ts"),
  ],
  [
    42,
    "ProjectionThreadLinkedPullRequest",
    () => import("./Migrations/042_ProjectionThreadLinkedPullRequest.ts"),
  ],
  [
    43,
    "ProjectionThreadsUnsettledAt",
    () => import("./Migrations/043_ProjectionThreadsUnsettledAt.ts"),
  ],
  [
    44,
    "ClearAutomaticProjectModelDefaults",
    () => import("./Migrations/044_ClearAutomaticProjectModelDefaults.ts"),
  ],
  [
    45,
    "ProjectionProjectsAutoPull",
    () => import("./Migrations/045_ProjectionProjectsAutoPull.ts"),
  ],
  [
    46,
    "RepairAutomaticSettlementTimestamps",
    () => import("./Migrations/046_RepairAutomaticSettlementTimestamps.ts"),
  ],
  [47, "ProjectionProjectIcon", () => import("./Migrations/047_ProjectionProjectIcon.ts")],
  [
    48,
    "ProjectionThreadBranchPullRequest",
    () => import("./Migrations/048_ProjectionThreadBranchPullRequest.ts"),
  ],
  [
    49,
    "ProjectionThreadsActiveOrderKey",
    () => import("./Migrations/049_ProjectionThreadsActiveOrderKey.ts"),
  ],
  [
    50,
    "ProjectionThreadPullRequests",
    () => import("./Migrations/050_ProjectionThreadPullRequests.ts"),
  ],
  [
    51,
    "ProjectionThreadMessageContext",
    () => import("./Migrations/051_ProjectionThreadMessageContext.ts"),
  ],
  [
    52,
    "ProjectionThreadTitleState",
    () => import("./Migrations/052_ProjectionThreadTitleState.ts"),
  ],
  [53, "PullRequestFilesViewed", () => import("./Migrations/053_PullRequestFilesViewed.ts")],
  [
    54,
    "ProjectionThreadsAutoSettleDisabledAt",
    () => import("./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts"),
  ],
  [55, "OrchestrationV2", () => import("./Migrations/055_OrchestrationV2.ts")],
  [
    56,
    "RemoveRedundantProjectionIndexes",
    () => import("./Migrations/056_RemoveRedundantProjectionIndexes.ts"),
  ],
  [57, "ScheduledTaskWebhooks", () => import("./Migrations/057_ScheduledTaskWebhooks.ts")],
  [58, "WebhookRelayDeliveries", () => import("./Migrations/058_WebhookRelayDeliveries.ts")],
  [59, "ScheduledTaskDelivery", () => import("./Migrations/059_ScheduledTaskDelivery.ts")],
  [60, "ScheduleDispatchTargets", () => import("./Migrations/060_ScheduleDispatchTargets.ts")],
  [61, "McpAppModelContext", () => import("./Migrations/061_McpAppModelContext.ts")],
  [
    62,
    "ThreadSnapshotWindowIndexes",
    () => import("./Migrations/062_ThreadSnapshotWindowIndexes.ts"),
  ],
  [63, "PullRequestReviewGuides", () => import("./Migrations/063_PullRequestReviewGuides.ts")],
  [64, "ThreadFailureLookupIndex", () => import("./Migrations/064_ThreadFailureLookupIndex.ts")],
  [65, "DropUnusedV1Projections", () => import("./Migrations/065_DropUnusedV1Projections.ts")],
  [
    66,
    "CanonicalizeThreadPullRequestLinks",
    () => import("./Migrations/066_CanonicalizeThreadPullRequestLinks.ts"),
  ],
  [67, "CodexUsageNativeTurnIndex", () => import("./Migrations/067_CodexUsageNativeTurnIndex.ts")],
  [
    68,
    "RepairClientSettlementTimestamps",
    () => import("./Migrations/068_RepairClientSettlementTimestamps.ts"),
  ],
  [69, "WebhookDedupe", () => import("./Migrations/069_WebhookDedupe.ts")],
  [70, "ShellStopRequestIndex", () => import("./Migrations/070_ShellStopRequestIndex.ts")],
  [71, "ThreadMessageSearch", () => import("./Migrations/071_ThreadMessageSearch.ts")],
  [72, "PeerLinks", () => import("./Migrations/072_PeerLinks.ts")],
  [73, "PeerLinkFence", () => import("./Migrations/073_PeerLinkFence.ts")],
  [74, "WaitingLinkRequestIndex", () => import("./Migrations/074_WaitingLinkRequestIndex.ts")],
  [75, "ActiveTurnItemIndexes", () => import("./Migrations/075_ActiveTurnItemIndexes.ts")],
  [
    76,
    "ExcludeAttachmentPlaceholdersFromSearch",
    () => import("./Migrations/076_ExcludeAttachmentPlaceholdersFromSearch.ts"),
  ],
  [77, "SubagentDeliveryState", () => import("./Migrations/077_SubagentDeliveryState.ts")],
  [
    78,
    "ProjectionProjectsPinArchive",
    () => import("./Migrations/078_ProjectionProjectsPinArchive.ts"),
  ],
  [
    79,
    "RepairBooleanSettledOverride",
    () => import("./Migrations/079_RepairBooleanSettledOverride.ts"),
  ],
  [
    80,
    "DropOrchestrationEventCorrelationIndex",
    () => import("./Migrations/080_DropOrchestrationEventCorrelationIndex.ts"),
  ],
  [81, "DelegatedRecoveryIndexes", () => import("./Migrations/081_DelegatedRecoveryIndexes.ts")],
  [82, "ScheduledTaskThreadMode", () => import("./Migrations/082_ScheduledTaskThreadMode.ts")],
  [
    83,
    "ProjectionMessageSearchText",
    () => import("./Migrations/083_ProjectionMessageSearchText.ts"),
  ],
  [84, "TurnItemConversationIndex", () => import("./Migrations/084_TurnItemConversationIndex.ts")],
  [85, "CommandReadIndexes", () => import("./Migrations/085_CommandReadIndexes.ts")],
  [86, "LastExecutedRunIndex", () => import("./Migrations/086_LastExecutedRunIndex.ts")],
  [87, "TurnItemCounts", () => import("./Migrations/087_TurnItemCounts.ts")],
  [88, "QueuedTurnInputIndex", () => import("./Migrations/088_QueuedTurnInputIndex.ts")],
  [
    89,
    "ProjectionProjectsCustomTitle",
    () => import("./Migrations/089_ProjectionProjectsCustomTitle.ts"),
  ],
  [90, "TurnItemTypeStatusIndex", () => import("./Migrations/090_TurnItemTypeStatusIndex.ts")],
  [91, "ShellThreadReadIndexes", () => import("./Migrations/091_ShellThreadReadIndexes.ts")],
  [92, "AuthConnectDevices", () => import("./Migrations/092_AuthConnectDevices.ts")],
  [93, "AuthConnectDeniedRequests", () => import("./Migrations/093_AuthConnectDeniedRequests.ts")],
  [
    94,
    "QueuedTurnInputIndexJsonValid",
    () => import("./Migrations/094_QueuedTurnInputIndexJsonValid.ts"),
  ],
  [95, "ProviderTurnAttemptIndex", () => import("./Migrations/095_ProviderTurnAttemptIndex.ts")],
  [
    96,
    "TurnItemMessageOrdinalIndex",
    () => import("./Migrations/096_TurnItemMessageOrdinalIndex.ts"),
  ],
  [97, "TurnItemInlineWorkOutput", () => import("./Migrations/097_TurnItemInlineWorkOutput.ts")],
  [
    98,
    "RepairStaleTitleRegeneration",
    () => import("./Migrations/098_RepairStaleTitleRegeneration.ts"),
  ],
  [99, "IssueTrackerBindings", () => import("./Migrations/099_IssueTrackerBindings.ts")],
  [100, "ActiveShellIndexIndexes", () => import("./Migrations/100_ActiveShellIndexIndexes.ts")],
  [101, "BackgroundRecoveryIndexes", () => import("./Migrations/101_BackgroundRecoveryIndexes.ts")],
  [102, "TurnStartReadIndexes", () => import("./Migrations/102_TurnStartReadIndexes.ts")],
  [103, "DelegatedTaskReadIndexes", () => import("./Migrations/103_DelegatedTaskReadIndexes.ts")],
  [104, "ThreadItemCounts", () => import("./Migrations/104_ThreadItemCounts.ts")],
  [105, "PeerLinkSessionBinding", () => import("./Migrations/105_PeerLinkSessionBinding.ts")],
  [
    106,
    "IssueTrackerAdditionalScopes",
    () => import("./Migrations/106_IssueTrackerAdditionalScopes.ts"),
  ],
  [
    107,
    "ProjectionProjectsTrackedFolders",
    () => import("./Migrations/107_ProjectionProjectsTrackedFolders.ts"),
  ],
  [108, "TaskFolders", () => import("./Migrations/108_TaskFolders.ts")],
  [109, "WorktreePathKeyIndex", () => import("./Migrations/109_WorktreePathKeyIndex.ts")],
  [110, "DeferredSlashCommandIndex", () => import("./Migrations/110_DeferredSlashCommandIndex.ts")],
  [111, "AgentFeedback", () => import("./Migrations/111_AgentFeedback.ts")],
  [112, "IssueTrackerAccounts", () => import("./Migrations/112_IssueTrackerAccounts.ts")],
  [113, "Workflows", () => import("./Migrations/113_Workflows.ts")],
  [114, "SupersededRunAttemptIndex", () => import("./Migrations/114_SupersededRunAttemptIndex.ts")],
  [115, "LayoutCommandApprovals", () => import("./Migrations/115_LayoutCommandApprovals.ts")],
  [116, "WorkflowSkippedRuns", () => import("./Migrations/116_WorkflowSkippedRuns.ts")],
  [117, "WorkflowRunIndexes", () => import("./Migrations/117_WorkflowRunIndexes.ts")],
  [118, "WorkflowRunTags", () => import("./Migrations/118_WorkflowRunTags.ts")],
  [119, "ForkHistoryMembership", () => import("./Migrations/119_ForkHistoryMembership.ts")],
  [120, "WorkflowMailSender", () => import("./Migrations/120_WorkflowMailSender.ts")],
  [121, "WorkflowPools", () => import("./Migrations/121_WorkflowPools.ts")],
  [122, "WorkflowRunSubject", () => import("./Migrations/122_WorkflowRunSubject.ts")],
  [
    123,
    "PeerLinkReachabilityErrors",
    () => import("./Migrations/123_PeerLinkReachabilityErrors.ts"),
  ],
  [124, "AgentFeedbackErrorCode", () => import("./Migrations/124_AgentFeedbackErrorCode.ts")],
  [125, "WorkflowOpenedRunReceipts", () => import("./Migrations/125_WorkflowOpenedRunReceipts.ts")],
  [126, "WorkflowRunTagIndex", () => import("./Migrations/126_WorkflowRunTagIndex.ts")],
  [127, "PullRequestThreadIndex", () => import("./Migrations/127_PullRequestThreadIndex.ts")],
  [
    128,
    "WorkflowRunReferenceLookup",
    () => import("./Migrations/128_WorkflowRunReferenceLookup.ts"),
  ],
  [
    129,
    "ScheduledTaskPendingOutcome",
    () => import("./Migrations/129_ScheduledTaskPendingOutcome.ts"),
  ],
  [130, "ScheduledRunPromptIndex", () => import("./Migrations/130_ScheduledRunPromptIndex.ts")],
  [
    131,
    "RunRestartContinuationIndex",
    () => import("./Migrations/131_RunRestartContinuationIndex.ts"),
  ],
  [132, "PendingSettleScripts", () => import("./Migrations/132_PendingSettleScripts.ts")],
  [133, "CleanMessageSearchIndex", () => import("./Migrations/133_CleanMessageSearchIndex.ts")],
  [134, "WorkflowRunResultPreviews", () => import("./Migrations/134_WorkflowRunResultPreviews.ts")],
  [
    135,
    "DropCommandReceiptSequenceIndex",
    () => import("./Migrations/135_DropCommandReceiptSequenceIndex.ts"),
  ],
  [
    136,
    "StripStoredToolOutputImageBytes",
    () => import("./Migrations/136_StripStoredToolOutputImageBytes.ts"),
  ],
  [
    137,
    "RefreshLinkLabelSearchText",
    () => import("./Migrations/137_RefreshLinkLabelSearchText.ts"),
  ],
  [138, "ScheduledTaskGateScript", () => import("./Migrations/138_ScheduledTaskGateScript.ts")],
  [
    139,
    "DropUnusedNodeAndTurnItemIndexes",
    () => import("./Migrations/139_DropUnusedNodeAndTurnItemIndexes.ts"),
  ],
  [140, "EffectClaimIndex", () => import("./Migrations/140_EffectClaimIndex.ts")],
  [
    141,
    "ActiveShellIndexDelegatedFrom",
    () => import("./Migrations/141_ActiveShellIndexDelegatedFrom.ts"),
  ],
  [
    142,
    "TurnItemFoldPlanningIndexes",
    () => import("./Migrations/142_TurnItemFoldPlanningIndexes.ts"),
  ],
  [143, "LimitRecoveryWakeIndex", () => import("./Migrations/143_LimitRecoveryWakeIndex.ts")],
  [144, "PendingHandoffIndex", () => import("./Migrations/144_PendingHandoffIndex.ts")],
  [145, "ThreadWorktreeLookupIndex", () => import("./Migrations/145_ThreadWorktreeLookupIndex.ts")],
  [146, "IssueThreadIndex", () => import("./Migrations/146_IssueThreadIndex.ts")],
  [147, "ScheduledTaskSendMode", () => import("./Migrations/147_ScheduledTaskSendMode.ts")],
  [
    148,
    "SubagentResultTransferIndex",
    () => import("./Migrations/148_SubagentResultTransferIndex.ts"),
  ],
  [149, "EffectOutboxPruneIndex", () => import("./Migrations/149_EffectOutboxPruneIndex.ts")],
  [150, "WorkflowStepThreadIndex", () => import("./Migrations/150_WorkflowStepThreadIndex.ts")],
  [151, "HomeWidgets", () => import("./Migrations/151_HomeWidgets.ts")],
  [
    152,
    "HomeWidgetInlineWorkOutput",
    () => import("./Migrations/152_HomeWidgetInlineWorkOutput.ts"),
  ],
  [153, "ActiveThreadGroupIndex", () => import("./Migrations/153_ActiveThreadGroupIndex.ts")],
  [154, "WebhookTaskDueIndex", () => import("./Migrations/154_WebhookTaskDueIndex.ts")],
  [155, "GuestShareLookupIndex", () => import("./Migrations/155_GuestShareLookupIndex.ts")],
  [156, "RunUpdatedEventIndex", () => import("./Migrations/156_RunUpdatedEventIndex.ts")],
  [
    157,
    "WorkflowRunsByWorkflowIndex",
    () => import("./Migrations/157_WorkflowRunsByWorkflowIndex.ts"),
  ],
  [158, "WorkflowExpiryIndexes", () => import("./Migrations/158_WorkflowExpiryIndexes.ts")],
  [159, "WorkflowRunningStepIndex", () => import("./Migrations/159_WorkflowRunningStepIndex.ts")],
  [160, "FreshContextRunIndex", () => import("./Migrations/160_FreshContextRunIndex.ts")],
  [
    161,
    "WorkflowRunsParentWaitIndex",
    () => import("./Migrations/161_WorkflowRunsParentWaitIndex.ts"),
  ],
  [162, "LiveRunForkIndex", () => import("./Migrations/162_LiveRunForkIndex.ts")],
  [
    163,
    "ProjectSettledThreadsIndex",
    () => import("./Migrations/163_ProjectSettledThreadsIndex.ts"),
  ],
  [
    164,
    "TimelineHistoryReadIndexes",
    () => import("./Migrations/164_TimelineHistoryReadIndexes.ts"),
  ],
  [
    165,
    "LegacyCommandReceiptsIndex",
    () => import("./Migrations/165_LegacyCommandReceiptsIndex.ts"),
  ],
  [166, "ThreadMessageCjkSearch", () => import("./Migrations/166_ThreadMessageCjkSearch.ts")],
  [
    167,
    "ProviderThreadNativeIdIndex",
    () => import("./Migrations/167_ProviderThreadNativeIdIndex.ts"),
  ],
  [168, "ProviderTurnUsageIndex", () => import("./Migrations/168_ProviderTurnUsageIndex.ts")],
  [
    169,
    "PendingMergeBackTransferIndex",
    () => import("./Migrations/169_PendingMergeBackTransferIndex.ts"),
  ],
  [170, "RemoteDelegatedTaskIndex", () => import("./Migrations/170_RemoteDelegatedTaskIndex.ts")],
  [171, "TurnPlanningIndexes", () => import("./Migrations/171_TurnPlanningIndexes.ts")],
  [172, "LiveWindowReadIndexes", () => import("./Migrations/172_LiveWindowReadIndexes.ts")],
  [173, "TaskFolderBaseBranch", () => import("./Migrations/173_TaskFolderBaseBranch.ts")],
  [
    174,
    "DeletedThreadWorktreeIndex",
    () => import("./Migrations/174_DeletedThreadWorktreeIndex.ts"),
  ],
  [
    175,
    "PullRequestWatchCandidateIndex",
    () => import("./Migrations/175_PullRequestWatchCandidateIndex.ts"),
  ],
  [176, "RemoteResultIndex", () => import("./Migrations/176_RemoteResultIndex.ts")],
  [177, "WorkflowRunOriginProject", () => import("./Migrations/177_WorkflowRunOriginProject.ts")],
  [178, "DeletedThreadIndex", () => import("./Migrations/178_DeletedThreadIndex.ts")],
  [179, "RunProviderInstanceIndex", () => import("./Migrations/179_RunProviderInstanceIndex.ts")],
  [180, "WorkflowStepThreadIndexes", () => import("./Migrations/180_WorkflowStepThreadIndexes.ts")],
  [
    181,
    "ProviderAutoUpdateReleases",
    () => import("./Migrations/181_ProviderAutoUpdateReleases.ts"),
  ],
  [182, "ScheduledTaskCreatedFrom", () => import("./Migrations/182_ScheduledTaskCreatedFrom.ts")],
  [183, "ContextHandoffWindowIndex", () => import("./Migrations/183_ContextHandoffWindowIndex.ts")],
  [
    184,
    "ScopedMessageSearchThreadTriggers",
    () => import("./Migrations/184_ScopedMessageSearchThreadTriggers.ts"),
  ],
  [185, "RefreshEscapeSearchText", () => import("./Migrations/185_RefreshEscapeSearchText.ts")],
  [186, "WorkflowStepMessage", () => import("./Migrations/186_WorkflowStepMessage.ts")],
  [
    187,
    "DeletedThreadCleanupClaims",
    () => import("./Migrations/187_DeletedThreadCleanupClaims.ts"),
  ],
  [
    188,
    "LatestAuthoredMessageIndex",
    () => import("./Migrations/188_LatestAuthoredMessageIndex.ts"),
  ],
  [189, "FewerEventIndexWrites", () => import("./Migrations/189_FewerEventIndexWrites.ts")],
  [190, "ResumingMessageIndex", () => import("./Migrations/190_ResumingMessageIndex.ts")],
  [
    191,
    "RunningNativeSubagentIndex",
    () => import("./Migrations/191_RunningNativeSubagentIndex.ts"),
  ],
  [
    192,
    "RefreshMultilineInlineCodeSearchText",
    () => import("./Migrations/192_RefreshMultilineInlineCodeSearchText.ts"),
  ],
  [
    193,
    "SharedSessionSubagentIndexes",
    () => import("./Migrations/193_SharedSessionSubagentIndexes.ts"),
  ],
  [194, "LaunchNotices", () => import("./Migrations/194_LaunchNotices.ts")],
  [195, "ShellLaunchOwners", () => import("./Migrations/195_ShellLaunchOwners.ts")],
  [196, "DefaultBotInteractionMode", () => import("./Migrations/196_DefaultBotInteractionMode.ts")],
  [197, "LaunchNoticeSourceRun", () => import("./Migrations/197_LaunchNoticeSourceRun.ts")],
  [198, "SubagentThreadIndex", () => import("./Migrations/198_SubagentThreadIndex.ts")],
  [199, "RunInstanceExecutionOrder", () => import("./Migrations/199_RunInstanceExecutionOrder.ts")],
  [200, "FewerTurnItemIndexes", () => import("./Migrations/200_FewerTurnItemIndexes.ts")],
  [201, "SyncedComposerDrafts", () => import("./Migrations/201_SyncedComposerDrafts.ts")],
  [202, "ProgressWrites", () => import("./Migrations/202_ProgressWrites.ts")],
  [203, "ComposerDraftItems", () => import("./Migrations/203_ComposerDraftItems.ts")],
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

// Startup screens warn before steps that scan or rewrite every turn item, event, or message.
const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([
  62, 64, 66, 68, 70, 71, 74, 75, 83, 84, 87, 88, 90, 94, 96, 97, 101, 133, 136, 137, 142, 152, 156,
  164, 166, 168, 171, 185, 188, 189, 190, 192,
]);

// The newest migration that can outlast the fixed 30-minute deadline of older service launchers on
// a large database. Under one, a remote update refuses a large database with it pending. Move this
// to a newer migration that rebuilds indexes over every turn item, event, or message.
// Fork ids: upstream's 139 (TurnItemFoldPlanningIndexes) is 142 here.
export const LATEST_DEADLINE_BREAKING_MIGRATION_ID = 142;

// Node accounts for the process's cgroup limit. Leave room for the WAL and other allocations.
export const migrationPrefetchBytes = (availableBytes: number) => Math.floor(availableBytes * 0.75);

// SQLite skips overflow pages during index builds, defeating filesystem read-ahead.
// Closing another descriptor here would drop SQLite's POSIX locks. Only a child opens the file.
const migrationPrefetch = Effect.fn("migrationPrefetch")(
  function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin" && platform !== "linux") return;
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    if (Option.isNone(spawner)) return;
    const sql = yield* SqlClient.SqlClient;
    const [db] = yield* sql<{ file: string; bytes: number }>`
      SELECT file, page_count * page_size AS bytes
      FROM pragma_database_list, pragma_page_count, pragma_page_size
      WHERE name = 'main'
    `;
    const MiB = 1024 * 1024;
    if (!db?.file || db.bytes < 128 * MiB) return;
    const readCommand = (skip: number, count: number) =>
      ChildProcess.make(
        "/bin/dd",
        [`if=${db.file}`, "of=/dev/null", `bs=${MiB}`, `skip=${skip}`, `count=${count}`],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          ...(platform === "linux" ? { forceKillAfter: "2 seconds" } : {}),
        },
      );

    if (platform === "darwin") {
      const totalMemory = yield* HostProcess.TotalMemoryBytes;
      yield* spawner.value.spawn(readCommand(0, Math.floor(totalMemory() / 2 / MiB)));
      return;
    }

    const available = yield* HostProcess.AvailableMemoryBytes;
    const count = Math.min(
      Math.ceil(db.bytes / (4 * MiB)),
      Math.floor(migrationPrefetchBytes(available()) / (4 * MiB)),
    );
    if (count < 1) return;
    // exitCode scopes each child to its read so a failure stops the other readers before migrations run.
    const read = Effect.fn("Migrations.readRange")(function* (skip: number) {
      const code = yield* spawner.value.exitCode(readCommand(skip, count));
      if (code !== 0) return yield* Effect.fail(code);
    });
    return Effect.forEach([0, count, 2 * count, 3 * count], read, {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.ignore);
  },
  Effect.catch(() => Effect.undefined),
);

const makeMigrationLoader = (throughId?: number): Migrator.Loader<never> =>
  Effect.succeed(
    migrationEntries
      .filter(([id]) => throughId === undefined || id <= throughId)
      .map(([id, name, load]) => [id, name, Effect.promise(load)] as const),
  );

const FIRST_V2_MIGRATION_ID = 55;
const manifestNames = new Map<number, string>(migrationManifest);
export const BUILD_MIGRATION_HEAD = Math.max(...migrationManifest.map(([id]) => id));
type MigrationRow = { readonly id: number; readonly name: string };

// A track switch is safe only when this build knows the recorded V2 history. Older
// databases can have site-local migrations before V2, so those remain warnings.
export function checkMigrationHistory(
  recorded: ReadonlyArray<MigrationRow>,
  throughId = BUILD_MIGRATION_HEAD,
) {
  const unknown = recorded.findLast(
    ({ id }) => id >= FIRST_V2_MIGRATION_ID && !manifestNames.has(id),
  );
  if (unknown) {
    return {
      reason: `This iglo.code build does not support database migration ${unknown.id}_${unknown.name}. Its latest migration is ${BUILD_MIGRATION_HEAD}. Start the build that wrote the database or update to a release that includes this migration.`,
    };
  }

  // Preview ids move before the migrator skips everything up to the highest recorded id.
  const previewHistory =
    throughId < FIRST_V2_MIGRATION_ID ? recorded : reconciledV2PreviewHistory(recorded);
  if (previewHistory === null) {
    return {
      reason:
        "Cannot upgrade V2 preview with unexpected later migrations. Start the build that wrote this database.",
    };
  }
  const history =
    throughId < 60 ? previewHistory : reconciledScheduleDispatchHistory(previewHistory);
  if (history === null) {
    return {
      reason: "Cannot reconcile plugin schedule migration with unexpected later migrations.",
    };
  }
  const latest = history.at(-1)?.id ?? 0;
  const names = new Map(history.map(({ id, name }) => [id, name]));
  for (const [id, name] of migrationManifest) {
    if (id < FIRST_V2_MIGRATION_ID || id > latest || id > throughId) continue;
    const actual = names.get(id);
    if (actual !== name) {
      return {
        reason: `This database's migration history would skip ${id}_${name} (recorded: ${actual ?? "nothing"}). Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
      };
    }
  }
  return {
    history,
    latest,
    preview: previewHistory !== recorded,
    scheduleDispatch: history !== previewHistory,
  };
}

// Earlier plugin builds recorded ScheduleDispatchTargets at 57 or 59 before main assigned
// those ids; this is the ledger reconcileScheduleDispatchMigration leaves behind.
function reconciledScheduleDispatchHistory(
  history: ReadonlyArray<MigrationRow>,
): ReadonlyArray<MigrationRow> | null {
  const legacy = history.find(
    ({ id, name }) => (id === 57 || id === 59) && name === "ScheduleDispatchTargets",
  );
  if (legacy === undefined) return history;
  const later = history.filter(({ id }) => id >= 57);
  const has = (id: number, name: string) => later.some((row) => row.id === id && row.name === name);
  const expected =
    legacy.id === 57
      ? later.length === 1
      : later.length === 3 && has(57, "ScheduledTaskWebhooks") && has(58, "WebhookRelayDeliveries");
  if (!expected) return null;
  return [
    ...history.filter(({ id }) => id < 57),
    { id: 57, name: "ScheduledTaskWebhooks" },
    { id: 58, name: "WebhookRelayDeliveries" },
    { id: 59, name: "ScheduledTaskDelivery" },
    { id: 60, name: "ScheduleDispatchTargets" },
  ];
}

/**
 * Callers check the tag of Effect's error, so this extends it. The message says which build to
 * start, so the CLI prints it without a stack trace.
 */
class UnsupportedMigrationHistoryError extends Migrator.MigrationError {
  override get [CliError.userMessage]() {
    return this.message;
  }
}

export const checkMigrations = Effect.fn("checkMigrations")(function* (throughId?: number) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return { latest: 0, preview: false, scheduleDispatch: false };
  const recorded = yield* sql<MigrationRow>`
    SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  const result = checkMigrationHistory(recorded, throughId);
  if (result.reason !== undefined) {
    return yield* new UnsupportedMigrationHistoryError({
      kind: "BadState",
      message: result.reason,
    });
  }
  const divergent = result.history.flatMap(({ id, name }) => {
    const expected = manifestNames.get(id);
    return expected === name ? [] : [`${id}:${name} (this build: ${expected ?? "unknown"})`];
  });
  if (divergent.length > 0) {
    yield* Effect.logWarning(
      "Database migration history diverges from this build; recorded migration ids are skipped, not reconciled by name.",
    ).pipe(Effect.annotateLogs({ divergent }));
  }
  return {
    latest: result.latest,
    preview: result.preview,
    scheduleDispatch: result.scheduleDispatch,
  };
});

export const isDatabaseBusy = (cause: unknown) =>
  SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError";

// Closing a writer can checkpoint a WAL left by a crashed server, even without a single write.
export const checkDatabaseFile = Effect.fn("checkDatabaseFile")(function* (
  filename: string,
  options?: {
    readonly writerWorker?: boolean;
    readonly sqliteClientLayer?: typeof NodeSqliteClient.layer;
  },
) {
  const clientLayer = options?.sqliteClientLayer ?? NodeSqliteClient.layer;
  yield* checkMigrations().pipe(
    Effect.provide(
      clientLayer({
        ...(options?.writerWorker === undefined ? {} : { writerWorker: options.writerWorker }),
        filename,
        readonly: true,
      }),
    ),
  );
});

const run = Migrator.make({});

// Earlier plugin builds used 57 and 59 before main assigned them. Move
// their ledger entry only after applying the missing upstream schema, because
// the migrator skips every id below the highest recorded migration.
const reconcileScheduleDispatchMigration = Effect.fn("reconcileScheduleDispatchMigration")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const tables =
          yield* sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'`;
        if (tables.length === 0) return [];
        const history = yield* sql<{
          readonly migration_id: number;
          readonly name: string;
        }>`SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id >= 57`;
        const legacy = history.find(
          (row) =>
            (row.migration_id === 57 || row.migration_id === 59) &&
            row.name === "ScheduleDispatchTargets",
        );
        if (legacy === undefined) return [];
        if (
          legacy.migration_id === 57
            ? history.length !== 1
            : history.length !== 3 ||
              !history.some(
                (row) => row.migration_id === 57 && row.name === "ScheduledTaskWebhooks",
              ) ||
              !history.some(
                (row) => row.migration_id === 58 && row.name === "WebhookRelayDeliveries",
              )
        )
          return yield* new Migrator.MigrationError({
            kind: "BadState",
            message: "Cannot reconcile plugin schedule migration with unexpected later migrations.",
          });
        if (legacy.migration_id === 57) {
          yield* (yield* Effect.promise(() => import("./Migrations/057_ScheduledTaskWebhooks.ts")))
            .default;
          yield* (yield* Effect.promise(() => import("./Migrations/058_WebhookRelayDeliveries.ts")))
            .default;
        }
        yield* (yield* Effect.promise(() => import("./Migrations/059_ScheduledTaskDelivery.ts")))
          .default;
        yield* sql`UPDATE effect_sql_migrations SET migration_id = 60 WHERE migration_id = ${legacy.migration_id}`;
        if (legacy.migration_id === 57)
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (57, 'ScheduledTaskWebhooks'), (58, 'WebhookRelayDeliveries')`;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (59, 'ScheduledTaskDelivery')`;
        return [
          ...(legacy.migration_id === 57
            ? ([
                [57, "ScheduledTaskWebhooks"],
                [58, "WebhookRelayDeliveries"],
              ] as const)
            : []),
          [59, "ScheduledTaskDelivery"],
        ] as const;
      }),
    );
  },
);

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  const {
    latest: latestRecordedId,
    preview,
    scheduleDispatch,
  } = yield* checkMigrations(toMigrationInclusive);
  // The desktop waits past its readiness budget until the finished line follows this one.
  if (
    preview ||
    scheduleDispatch ||
    latestRecordedId < (toMigrationInclusive ?? BUILD_MIGRATION_HEAD)
  ) {
    yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  }
  const previewMigrations = preview ? yield* reconcileV2PreviewMigration() : [];
  const scheduleDispatchMigrations = scheduleDispatch
    ? yield* reconcileScheduleDispatchMigration()
    : [];
  const pending = migrationEntries.filter(
    ([id]) =>
      id > latestRecordedId && (toMigrationInclusive === undefined || id <= toMigrationInclusive),
  );
  // One transaction per migration: an index build on a large database can take minutes, and a
  // restart then resumes after the last finished migration instead of rolling all of them back.
  const executedMigrations: Array<readonly [id: number, name: string]> = [
    ...previewMigrations,
    ...scheduleDispatchMigrations,
  ];
  yield* Effect.gen(function* () {
    const prefetch =
      latestRecordedId > 0 &&
      pending.some(([id]) => id === 142 || id === 152 || id === 156 || id === 189)
        ? yield* migrationPrefetch()
        : undefined;
    for (const [index, [id, name]] of pending.entries()) {
      const step = {
        current: index + 1,
        total: pending.length,
        ...(LONG_MIGRATION_IDS.has(id) || (index === 0 && prefetch) ? { long: true } : {}),
      };
      if (Option.isSome(progress)) {
        yield* Ref.set(progress.value.current, step);
      }
      if (latestRecordedId > 0) {
        yield* Effect.log(formatDatabaseMigrationProgress(step)).pipe(
          Effect.annotateLogs({
            migration: `${id}_${name}`,
            progress: `${index + 1} of ${pending.length}`,
          }),
        );
      }
      if (index === 0 && prefetch) yield* prefetch;
      executedMigrations.push(...(yield* run({ loader: makeMigrationLoader(id) })));
    }
  }).pipe(
    Effect.scoped,
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(Effect.annotateLogs({ migrations }));

  return executedMigrations;
});
