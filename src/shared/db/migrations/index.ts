import type Database from 'better-sqlite3';

import { log } from '../../log.js';
import { EXTENSION_MIGRATIONS, type ExtensionMigrations } from '../../extension-host/extension-migrations.generated.js';
import { migration001CreateInitialSchema } from './001-initial.js';
import { migration002CreateChatSdkStateTables } from './002-chat-sdk-state.js';
import { moduleAgentToAgentDestinations } from './module-agent-to-agent-destinations.js';
import { migration008CreateUnregisteredSenders } from './008-dropped-messages.js';
import { migration009DropPendingCredentials } from './009-drop-pending-credentials.js';
import { migration010ReplaceTriggerRulesWithEngageModes } from './010-engage-modes.js';
import { migration011CreatePendingSenderApprovals } from './011-pending-sender-approvals.js';
import { migration012AddChannelDenialAndPendingChannelApprovals } from './012-channel-registration.js';
import { migration013DeleteOnecliCredentialApprovals } from './013-drop-onecli-approvals.js';
import { migration014CreateLogicalChannels } from './014-logical-channels.js';
import { migration015CreatePendingLogicalChannelBindings } from './015-pending-logical-channel-bindings.js';
import { migration016AddPendingBindingOptions } from './016-pending-logical-channel-options.js';
import { migration017CreateApiOutletsAndGroupRules } from './017-api-outlets.js';
import { migration018CreateMessageCache } from './018-message-cache.js';
import { migration019AddReviewForkSettings } from './019-review-fork.js';
import { migration020CreateAuditEvents } from './020-audit-events.js';
import { migration021RebuildAuditEventsWithEnumChecks } from './021-audit-events-enum-checks.js';
import { migration022SeedCodexOutlet } from './022-codex-outlet.js';
import { migration023CreateBrowserForegroundGrants } from './023-browser-gateway-foreground-grants.js';
import { migration024CreateAppliedFeedbackOperations } from './024-applied-feedback-operations.js';
import { migration025AddUniqueActiveSessionIndex } from './025-sessions-unique-active.js';
import { migration026AddUniqueActiveLogicalSessionIndex } from './026-sessions-unique-logical-active.js';
import { migration027CreateRuntimeEvents } from './027-runtime-events.js';
import { migration028AddSkillCuratorSettings } from './028-skill-manage.js';
import { migration029CreateRuntimeEventAcks } from './029-runtime-event-acks.js';
import { migration030UpsertZenmuxVertexOutlet } from './030-zenmux-vertex-outlet.js';
import { migration032UpsertCodexZenmuxOutlet } from './032-codex-zenmux-outlet.js';
import { migration033NoOp } from './033-codex-cpa-outlet.js';
import { migration035CreateChronicleWebConversations } from './035-chronicle-web-conversations.js';
import { migration036CreateKanbanTables } from './036-kanban.js';
import { migration037CreateInboundJournal } from './037-inbound-journal.js';
import { migration038AddChannelAndSenderApprovalRenderFields } from './038-approval-render-metadata.js';
import { migration039CreateContainerConfigs } from './039-container-configs.js';
import { migration040AddContainerCliScope } from './040-cli-scope.js';
import { migration041CreateNmemExportCursor } from './041-nmem-export-cursor.js';
import { migration042CreateNmemScopeSettings } from './042-nmem-scope-settings.js';
import { migration043AddContainerAuthMode } from './043-container-configs-auth-mode.js';
import { migration044AddAgentlyMailSwitch } from './044-agently-mail-enabled.js';
import { migration045AddNmemExportCursorEpoch } from './045-nmem-export-cursor-epoch.js';
import { migration046CreateTelegramTopicTitles } from './046-telegram-topic-titles.js';
import { migration047CreateOutletCredentialPool } from './047-outlet-credential-pool.js';
import { migration048CreateDeadDeliveryTargets } from './048-dead-delivery-targets.js';
import { migration049AddReviewWriteApprovalSwitch } from './049-review-write-approval.js';
import { migration050AddNmemWriteMode } from './050-nmem-write-mode.js';
import { migration051CreateUsageTurns } from './051-usage-turns.js';
import { migration052AddVoiceTranscriptionSettings } from './052-voice-transcription.js';
import { migration053AddKanbanBoardPause } from './053-kanban-board-pause.js';
import { migration054CreateSpawnPauseState } from './054-spawn-pause-state.js';
import { migration055RecreateVoiceEchoColumnDefaultOn } from './055-voice-echo-default-on.js';
import { migration057CreateEudicWordbook } from './057-eudic-wordbook.js';
import { migration058AddNmemCapabilityMode } from './058-nmem-capability-mode.js';
import { migration059CreateNmemAuditReports } from './059-nmem-audit-reports.js';
import { migration060CreateNmemAuditSubmissions } from './060-nmem-audit-submissions.js';
import { migration061CreateNmemGovernanceCases } from './061-nmem-governance-cases.js';
import { migration062AddGovernanceReviewVersions } from './062-nmem-governance-review-versions.js';
import { migration063AddGovernanceExecutionReceipts } from './063-nmem-governance-execution-receipts.js';
import { migration068AddAndBackfillUsageCacheTokens } from './068-usage-cache-breakdown.js';
import { migration070CreateLearningRuntimeTables } from './070-dynamic-learning-runtime.js';
import { migration071AddLearningEpisodeState } from './071-goal-directed-learning-state.js';
import { migration072AddLearningHandoffs } from './072-learning-handoff-controls.js';
import { migration073CreateLearningCourses } from './073-learning-course-lifecycle.js';
import { migration074RebuildActiveSessionIndexAndIndexMessageCache } from './074-session-index-and-message-cache-index.js';
import { migration075DropMessageCacheTimestampIndex } from './075-drop-unused-message-cache-index.js';
import { migration076CreateLearningDeliveryLedger } from './076-learning-delivery-ledger.js';
import { migration077AddLearningCourseStages } from './077-learning-course-stages.js';
import { migration078AddAgentGroupArchivedAt } from './078-agent-group-archived.js';
import { migration079CreateIssueAcks } from './079-issue-acks.js';
import { migration080AddNmemExportDualCursor } from './080-nmem-export-dual-cursor.js';
import { migration081CreateUsageTurnModels } from './081-usage-turn-models.js';
import { migration082CopyGroupProviderToContainerConfigs } from './082-provider-column-convergence.js';
import { migration083AddContainerCodexModel } from './083-container-configs-codex-model.js';
import { migration084CreateTelegramPairings } from './084-telegram-pairings.js';
import { migration085CreateGroupConfigRevisions } from './085-group-config-revisions.js';
import { migration086CreateInstallationConfigRevisions } from './086-installation-settings.js';
import { migration087CreateInstallationConfigCategoryModes } from './087-installation-settings-category-modes.js';
import { migration088CreateMountPlanCutover } from './088-mount-plan-cutover.js';
import { migration089CreateStorageOperationLeases } from './089-storage-operation-leases.js';
import { migration090AddApprovalQuestionField } from './090-approval-question-render-metadata.js';
import { migration091AddSessionReviewLastSeq } from './091-review-content-watermark.js';
import { migration092AddReviewNotifySwitch } from './092-review-notify-enabled.js';
import { migration093CreateReviewNotifyReceipts } from './093-review-notify-receipts.js';
import { migration094CreateReviewProbeScheduleReceipts } from './094-review-probe-schedule-receipts.js';
import { migration095CreateReviewRuns } from './095-review-runs.js';
import { migration096AddReviewAnalyzedAndAppliedSeq } from './096-review-watermarks.js';
import { migration097AddUpstreamAuthAndSeedClaudeOauthOutlet } from './097-claude-oauth-outlet.js';
import { migration098AddExplicitRuntimeRoutes } from './098-explicit-runtime-routes.js';
import { migration104CreateReviewSnapshotRetries } from './104-review-snapshot-retry-state.js';
import { migration105AddContainerMcpTools } from './105-container-config-mcp-tools.js';
import { migration106RetireVerificationEffectsAndExtendCuratorAge } from './106-review-hermes-guards.js';
import { migration108AddGovernanceFailureMessages } from './108-nmem-governance-messages.js';
import { migration107CreateDashboardPasskeys } from './107-dashboard-passkeys.js';
import { migration122AddUsageSnapshotColumns } from './122-usage-cumulative-snapshots.js';
import { migration123CorrectHistoricalClaudeUsage } from './123-usage-history-correction.js';
import { migration124CreateDashboardAuthFallbacks } from './124-dashboard-auth-fallbacks.js';
import { migration125CreateIssueInspections } from './125-issue-inspections.js';
import { migration126CreateIssueInspectionCoverage } from './126-issue-inspection-coverage.js';
import { migration129CreateWorkItemReviews } from './129-work-item-reviews.js';
import { migration130AddMessagingGroupDisabledAt } from './130-messaging-group-disabled.js';
import { migration131AddIssueInspectionModel } from './131-issue-inspection-model.js';
import { migration132StripInternalRefsFromLearningSummaries } from './132-learning-summary-internal-refs.js';
import { migration137DropAgentGroupOutletRules } from './137-drop-agent-group-outlet-rules.js';
import { migration138DropContainerAuthModeAndCodexModel } from './138-drop-container-config-auth-model-mirrors.js';
import { migration139MoveContainerJsonIntoGroupConfig } from './139-group-config-single-source.js';
import { migration140CreateChronicleVoiceSessions } from './140-chronicle-voice-sessions.js';
import { migration140CreateInboundTextCopiesFromJournal } from './140-inbound-text-copies.js';
import { migration141HandEmailDigestChannelToSoul } from './141-email-digest-chat-soul.js';
import { migration142RecordChronicleVoiceSessionMode } from './142-chronicle-voice-session-mode.js';
import { moduleApprovalsPendingApprovals } from './module-approvals-pending-approvals.js';
import { moduleApprovalsTitleOptions } from './module-approvals-title-options.js';

export interface Migration {
  version: number;
  name: string;
  up: (db: Database.Database) => void;
  afterCommit?: () => void;
}

export const coreMigrations: Migration[] = [
  migration001CreateInitialSchema,
  migration002CreateChatSdkStateTables,
  moduleApprovalsPendingApprovals,
  moduleAgentToAgentDestinations,
  moduleApprovalsTitleOptions,
  migration008CreateUnregisteredSenders,
  migration009DropPendingCredentials,
  migration010ReplaceTriggerRulesWithEngageModes,
  migration011CreatePendingSenderApprovals,
  migration012AddChannelDenialAndPendingChannelApprovals,
  migration013DeleteOnecliCredentialApprovals,
  migration014CreateLogicalChannels,
  migration015CreatePendingLogicalChannelBindings,
  migration016AddPendingBindingOptions,
  migration017CreateApiOutletsAndGroupRules,
  migration018CreateMessageCache,
  migration019AddReviewForkSettings,
  migration020CreateAuditEvents,
  migration021RebuildAuditEventsWithEnumChecks,
  migration022SeedCodexOutlet,
  migration023CreateBrowserForegroundGrants,
  migration024CreateAppliedFeedbackOperations,
  migration025AddUniqueActiveSessionIndex,
  migration026AddUniqueActiveLogicalSessionIndex,
  migration027CreateRuntimeEvents,
  migration028AddSkillCuratorSettings,
  migration029CreateRuntimeEventAcks,
  migration030UpsertZenmuxVertexOutlet,
  migration032UpsertCodexZenmuxOutlet,
  migration033NoOp,
  migration035CreateChronicleWebConversations,
  migration036CreateKanbanTables,
  migration037CreateInboundJournal,
  migration038AddChannelAndSenderApprovalRenderFields,
  migration039CreateContainerConfigs,
  migration040AddContainerCliScope,
  migration041CreateNmemExportCursor,
  migration042CreateNmemScopeSettings,
  migration043AddContainerAuthMode,
  migration044AddAgentlyMailSwitch,
  migration045AddNmemExportCursorEpoch,
  migration046CreateTelegramTopicTitles,
  migration047CreateOutletCredentialPool,
  migration048CreateDeadDeliveryTargets,
  migration049AddReviewWriteApprovalSwitch,
  migration050AddNmemWriteMode,
  migration051CreateUsageTurns,
  migration052AddVoiceTranscriptionSettings,
  migration053AddKanbanBoardPause,
  migration054CreateSpawnPauseState,
  migration055RecreateVoiceEchoColumnDefaultOn,
  migration057CreateEudicWordbook,
  migration058AddNmemCapabilityMode,
  migration059CreateNmemAuditReports,
  migration060CreateNmemAuditSubmissions,
  migration061CreateNmemGovernanceCases,
  migration062AddGovernanceReviewVersions,
  migration063AddGovernanceExecutionReceipts,
  migration068AddAndBackfillUsageCacheTokens,
  migration070CreateLearningRuntimeTables,
  migration071AddLearningEpisodeState,
  migration072AddLearningHandoffs,
  migration073CreateLearningCourses,
  migration074RebuildActiveSessionIndexAndIndexMessageCache,
  migration075DropMessageCacheTimestampIndex,
  migration076CreateLearningDeliveryLedger,
  migration077AddLearningCourseStages,
  migration078AddAgentGroupArchivedAt,
  migration079CreateIssueAcks,
  migration080AddNmemExportDualCursor,
  migration081CreateUsageTurnModels,
  migration082CopyGroupProviderToContainerConfigs,
  migration083AddContainerCodexModel,
  migration084CreateTelegramPairings,
  migration085CreateGroupConfigRevisions,
  migration086CreateInstallationConfigRevisions,
  migration087CreateInstallationConfigCategoryModes,
  migration088CreateMountPlanCutover,
  migration089CreateStorageOperationLeases,
  migration090AddApprovalQuestionField,
  migration091AddSessionReviewLastSeq,
  migration092AddReviewNotifySwitch,
  migration093CreateReviewNotifyReceipts,
  migration094CreateReviewProbeScheduleReceipts,
  migration095CreateReviewRuns,
  migration096AddReviewAnalyzedAndAppliedSeq,
  migration097AddUpstreamAuthAndSeedClaudeOauthOutlet,
  migration098AddExplicitRuntimeRoutes,
  migration104CreateReviewSnapshotRetries,
  migration105AddContainerMcpTools,
  migration106RetireVerificationEffectsAndExtendCuratorAge,
  migration107CreateDashboardPasskeys,
  migration108AddGovernanceFailureMessages,
  migration122AddUsageSnapshotColumns,
  migration123CorrectHistoricalClaudeUsage,
  migration124CreateDashboardAuthFallbacks,
  migration125CreateIssueInspections,
  migration126CreateIssueInspectionCoverage,
  migration129CreateWorkItemReviews,
  migration130AddMessagingGroupDisabledAt,
  migration131AddIssueInspectionModel,
  migration132StripInternalRefsFromLearningSummaries,
  migration137DropAgentGroupOutletRules,
  migration138DropContainerAuthModeAndCodexModel,
  migration139MoveContainerJsonIntoGroupConfig,
  migration140CreateChronicleVoiceSessions,
  migration140CreateInboundTextCopiesFromJournal,
  migration141HandEmailDigestChannelToSoul,
  migration142RecordChronicleVoiceSessionMode,
];

export function mergeMigrations(core: readonly Migration[], extensions: readonly ExtensionMigrations[]): Migration[] {
  const lists = [core, ...extensions.map((entry) => entry.migrations)];
  const positions = lists.map(() => 0);
  const merged: Migration[] = [];
  for (;;) {
    let pick = -1;
    for (let index = 0; index < lists.length; index += 1) {
      const candidate = lists[index][positions[index]];
      if (!candidate) continue;
      if (pick === -1 || candidate.version < lists[pick][positions[pick]].version) pick = index;
    }
    if (pick === -1) return merged;
    merged.push(lists[pick][positions[pick]]);
    positions[pick] += 1;
  }
}

export const migrations: Migration[] = mergeMigrations(coreMigrations, EXTENSION_MIGRATIONS);

export function runMigrations(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY,
      name    TEXT NOT NULL,
      applied TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_schema_version_name ON schema_version(name);
  `);

  const applied = new Set<string>(
    (db.prepare('SELECT name FROM schema_version').all() as { name: string }[]).map((r) => r.name),
  );
  const pending = migrations.filter((m) => !applied.has(m.name));
  if (pending.length === 0) return;

  log.info('Running migrations', { count: pending.length });

  for (const m of pending) {
    const apply = db.transaction((): boolean => {
      const alreadyApplied = db.prepare('SELECT 1 FROM schema_version WHERE name = ?').get(m.name);
      if (alreadyApplied) return false;
      m.up(db);
      const next = (db.prepare('SELECT COALESCE(MAX(version), 0) + 1 AS v FROM schema_version').get() as { v: number })
        .v;
      db.prepare('INSERT INTO schema_version (version, name, applied) VALUES (?, ?, ?)').run(
        next,
        m.name,
        new Date().toISOString(),
      );
      return true;
    });
    if (apply.immediate()) {
      log.info('Migration applied', { name: m.name });
      m.afterCommit?.();
    }
  }
}
