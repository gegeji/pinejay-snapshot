import fs from 'fs';
import { RUNTIME_BOARD_PORT } from '../../shared/config.js';
import {
  readPublicAccessState,
  storePublicAccess,
  validatePublicAccessInput,
} from '../../shared/runtime-board/public-access-settings.js';
import path from 'path';

import { ProductError } from '../../shared/i18n/product-errors.js';

import { GROUPS_DIR } from '../../shared/config.js';
import { log } from '../../shared/log.js';
import {
  deleteAgentGroupCascade as dbDeleteAgentGroupCascade,
  getAgentGroup,
  getAgentGroupByFolder,
  getAgentGroupDependencies,
  getAllAgentGroups,
  setAgentGroupArchived,
} from '../../shared/db/agent-groups.js';
import { getDb } from '../../shared/db/connection.js';
import { getActiveContainerIncarnation, isContainerRunning, killContainer } from '../container/container-runner.js';
import { clearIssueAck, setIssueAck as dbSetIssueAck } from '../../shared/db/issue-acks.js';
import {
  getSpawnPauseState as dbGetSpawnPauseState,
  setSpawnPause as dbSetSpawnPause,
} from '../../shared/db/spawn-pause.js';
import { getSession, getSessionsByAgentGroup } from '../../shared/db/sessions.js';
import { cancelDelivery, retryDeliveryNow } from '../../shared/db/session-db.js';
import { provisionAgentGroup } from '../../shared/groups-host/group-provision.js';
import { inboundDbPath, openInboundDb, openOutboundDb } from '../session/session-manager.js';
import type { BoardWriteBackends } from '../../shared/contracts/host-service.js';
import type { AgentGroup } from '../../shared/types.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { resolveBackupRoots, runBackup } from '../../shared/workflow/backup.js';
import { queryGroupConfig, type GroupConfigView } from './group-config-read.js';
import {
  applyGroupConfigWrite,
  type GroupConfigWriteResult,
  type NormalizedGroupConfigWrite,
} from '../../shared/runtime-board/group-config-write.js';
import type { WizardCreateInput } from './wizard-create.js';
import { recordAuditEvent, type RecordAuditEventInput } from '../../shared/db/audit-events.js';
import { realtimeHub } from './realtime-hub.js';
import { RuntimeBoardWriteRouter, type WriteOpReceipt } from './write-routes.js';
import type {
  BackupOpResult,
  BackupStatus,
  DeliveryOpResult,
  GroupArchiveOpResult,
  GroupDeleteInfo,
  IssueAckOpResult,
  PublicAccessBackend,
  RebuildGroupOpResult,
  RuntimeBoardWriteBackends,
  SpawnPauseStateView,
  StopContainerOpResult,
  SuggestedJobOpResult,
  WidgetDeleteOpResult,
  WizardCreateResult,
} from './write-routes.js';

const BACKUPS_DIR_NAME = 'backups';

function withInboundDb<T>(
  agentGroupId: string,
  sessionId: string,
  fn: (db: import('better-sqlite3').Database) => T,
): T {
  const db = openInboundDb(agentGroupId, sessionId);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function provided<K extends keyof BoardWriteBackends>(
  backends: BoardWriteBackends,
  operation: K,
): NonNullable<BoardWriteBackends[K]> {
  const run = backends[operation];
  if (!run) throw new Error(`No extension provides the board write operation ${operation}`);
  return run as NonNullable<BoardWriteBackends[K]>;
}

export function createDefaultWriteBackends(extensions: BoardWriteBackends = {}): RuntimeBoardWriteBackends {
  return {
    cancelDelivery(sessionId: string, messageId: string, reason: string): DeliveryOpResult {
      const session = getSession(sessionId);
      if (!session) return { sessionFound: false };
      withInboundDb(session.agent_group_id, session.id, (db) => cancelDelivery(db, messageId, reason));
      return { sessionFound: true };
    },

    retryDeliveryNow(sessionId: string, messageId: string): DeliveryOpResult {
      const session = getSession(sessionId);
      if (!session) return { sessionFound: false };
      const touched = withInboundDb(session.agent_group_id, session.id, (db) => retryDeliveryNow(db, messageId));
      return { sessionFound: true, touched };
    },

    async acceptSuggestedJob(sessionId: string, suggestionId: string): Promise<SuggestedJobOpResult> {
      const session = getSession(sessionId);
      if (!session) return { sessionFound: false };
      await provided(extensions, 'acceptSuggestedJob')(session, suggestionId);
      return { sessionFound: true };
    },

    async dismissSuggestedJob(sessionId: string, suggestionId: string): Promise<SuggestedJobOpResult> {
      const session = getSession(sessionId);
      if (!session) return { sessionFound: false };
      await provided(extensions, 'dismissSuggestedJob')(session, suggestionId);
      return { sessionFound: true };
    },

    runBackup(): BackupOpResult {
      const result = runBackup({ cwd: process.cwd() }, { featureDatabases: [] });
      return { ok: result.ok, severity: result.severity, reason: result.reason, details: result.details };
    },

    getBackupStatus(): BackupStatus {
      const roots = resolveBackupRoots(process.cwd());
      const dir = path.join(roots.dataDir, BACKUPS_DIR_NAME);
      let entries: string[];
      try {
        entries = fs.readdirSync(dir);
      } catch {
        return { backups: [] };
      }
      const backups = entries
        .filter((name) => name.startsWith('nanoclaw-backup') && name.endsWith('.tar.gz'))
        .map((name) => {
          const stat = fs.statSync(path.join(dir, name));
          return { name, sizeBytes: stat.size, createdAt: stat.mtime.toISOString() };
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return { backups };
    },

    getSpawnPauseState(): SpawnPauseStateView {
      return dbGetSpawnPauseState();
    },

    setSpawnPause(paused: boolean, actorId: string, reason: string | null): SpawnPauseStateView {
      dbSetSpawnPause(paused, {
        actorKind: 'user',
        actorId,
        reason,
        now: new Date().toISOString(),
      });
      return dbGetSpawnPauseState();
    },

    stopContainer(sessionId: string, reason: string): StopContainerOpResult {
      const session = getSession(sessionId);
      if (!session) return { sessionFound: false };
      const wasRunning = isContainerRunning(session.id);
      killContainer(session.id, reason);
      return { sessionFound: true, stopped: wasRunning };
    },
    async cancelCurrentTask(sessionId, taskId, requestId) {
      const session = getSession(sessionId);
      if (!session) return { sessionFound: false };
      const incarnationId = getActiveContainerIncarnation(sessionId);
      if (!incarnationId || !isContainerRunning(sessionId))
        return { sessionFound: true, current: false, cancelled: false };
      const readState = (key: string): Record<string, unknown> | null => {
        const db = openOutboundDb(session.agent_group_id, sessionId);
        try {
          const row = db.prepare('SELECT value FROM session_state WHERE key = ?').get(key) as
            { value: string } | undefined;
          return row ? (JSON.parse(row.value) as Record<string, unknown>) : null;
        } finally {
          db.close();
        }
      };
      const turn = readState('current_turn');
      if (turn?.classification !== 'task' || turn.taskId !== taskId || turn.incarnationId !== incarnationId) {
        return { sessionFound: true, current: false, cancelled: false };
      }
      const file = path.join(path.dirname(inboundDbPath(session.agent_group_id, sessionId)), '.host-task-cancel.json');
      const temporary = `${file}.${newId('tmp')}`;
      fs.writeFileSync(temporary, JSON.stringify({ requestId, sessionId, incarnationId, taskId }), { mode: 0o600 });
      fs.renameSync(temporary, file);
      try {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const ack = readState('host_task_cancel_ack');
          if (
            ack?.requestId === requestId &&
            ack.taskId === taskId &&
            ack.incarnationId === incarnationId &&
            ack.result === 'cancelled'
          ) {
            return { sessionFound: true, current: true, cancelled: true };
          }
          if (getActiveContainerIncarnation(sessionId) !== incarnationId)
            return { sessionFound: true, current: false, cancelled: false };
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const latest = readState('current_turn');
        if (latest?.classification !== 'task' || latest.taskId !== taskId)
          return { sessionFound: true, current: false, cancelled: false };
        throw new ProductError('task_cancel_confirm_timeout', {});
      } finally {
        try {
          const pending = JSON.parse(fs.readFileSync(file, 'utf8')) as { requestId?: string };
          if (pending.requestId === requestId) fs.unlinkSync(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
            log.warn('Task cancel request cleanup failed', { err: error, sessionId, taskId });
        }
      }
    },

    rebuildGroupContainers(agentGroupId: string, reason: string): RebuildGroupOpResult {
      const group = getAgentGroup(agentGroupId);
      if (!group) return { groupFound: false };
      let stoppedCount = 0;
      for (const session of getSessionsByAgentGroup(agentGroupId)) {
        if (isContainerRunning(session.id)) {
          killContainer(session.id, reason);
          stoppedCount += 1;
        }
      }
      return { groupFound: true, stoppedCount };
    },

    loadGroupConfig(agentGroupId: string): GroupConfigView | null {
      return queryGroupConfig(agentGroupId);
    },

    saveGroupConfig(
      agentGroupId: string,
      value: NormalizedGroupConfigWrite,
      actor: { actorId: string; operationId: string | null },
      expectedRevisionId?: string | null,
    ): Promise<GroupConfigWriteResult> {
      return applyGroupConfigWrite(agentGroupId, value, actor, expectedRevisionId);
    },

    createAgentViaWizard(value: WizardCreateInput): WizardCreateResult {
      if (getAgentGroupByFolder(value.folder)) {
        return { created: false, agentGroupId: null, error: `folder "${value.folder}" already exists` };
      }
      if (getAllAgentGroups().some((g) => g.name === value.name)) {
        return { created: false, agentGroupId: null, error: `an agent named "${value.name}" already exists` };
      }

      const groupPath = path.join(GROUPS_DIR, value.folder);
      const resolved = path.resolve(groupPath);
      const groupsDir = path.resolve(GROUPS_DIR);
      if (!resolved.startsWith(groupsDir + path.sep)) {
        return { created: false, agentGroupId: null, error: 'invalid folder path' };
      }

      const agentGroupId = newId('ag');
      const now = new Date().toISOString();
      const group: AgentGroup = {
        id: agentGroupId,
        name: value.name,
        folder: value.folder,
        created_at: now,
      };

      const folderPreexisted = fs.existsSync(groupPath);

      try {
        getDb().transaction(() => {
          provisionAgentGroup(group, {
            instructions: value.instructions ?? undefined,
            ...(value.channel ? { channel: value.channel } : {}),
            ...(value.outlet ? { outlet: value.outlet } : {}),
            effort: value.effort,
          });
        })();
      } catch (err) {
        if (!folderPreexisted) fs.rmSync(groupPath, { recursive: true, force: true });
        throw err;
      }

      return { created: true, agentGroupId };
    },

    loadGroupForDelete(agentGroupId: string): GroupDeleteInfo | null {
      const group = getAgentGroup(agentGroupId);
      if (!group) return null;
      const dependencies = getAgentGroupDependencies(agentGroupId);
      const hasLiveContainer = getSessionsByAgentGroup(agentGroupId).some((s) => isContainerRunning(s.id));
      return {
        group: { ...(group as unknown as Record<string, unknown>) },
        name: group.name,
        folder: group.folder,
        dependencies,
        hasLiveContainer,
      };
    },

    deleteAgentGroupCascade(agentGroupId: string): void {
      dbDeleteAgentGroupCascade(agentGroupId);
    },

    setGroupArchived(agentGroupId: string, archived: boolean, reason: string | null): GroupArchiveOpResult {
      const group = getAgentGroup(agentGroupId);
      if (!group) return { groupFound: false, archivedAt: null };
      const archivedAt = archived ? new Date().toISOString() : null;
      setAgentGroupArchived(agentGroupId, archivedAt);
      log.info('agent group archive state changed', { agentGroupId, archived, archivedAt, reason });
      return { groupFound: true, archivedAt };
    },

    deleteWidget(widgetId: string): WidgetDeleteOpResult {
      const res = provided(extensions, 'deleteWidget')(widgetId);
      if (!res.found) return { widgetFound: false };
      return { widgetFound: true, alreadyDeleted: res.alreadyDeleted, title: res.title };
    },

    setIssueAck(issueKey: string, until: string | null, reason: string | null): IssueAckOpResult {
      if (until === null) {
        clearIssueAck(issueKey);
        return { until: null, reason: null };
      }
      dbSetIssueAck(issueKey, until, reason, new Date().toISOString());
      return { until, reason };
    },
  };
}

export const defaultPublicAccessBackend: PublicAccessBackend = {
  state: readPublicAccessState,
  validate: (origin, port) => validatePublicAccessInput(origin, port, RUNTIME_BOARD_PORT),
  store: storePublicAccess,
};

export function createRuntimeBoardWriteRouter(
  extensions: BoardWriteBackends = {},
  overrides: {
    backends?: RuntimeBoardWriteBackends;
    publicAccess?: PublicAccessBackend;
    recordAudit?: (input: RecordAuditEventInput) => void;
    publishReceipt?: (receipt: WriteOpReceipt) => void;
  } = {},
): RuntimeBoardWriteRouter {
  return new RuntimeBoardWriteRouter({
    backends: overrides.backends ?? createDefaultWriteBackends(extensions),
    publicAccess: overrides.publicAccess ?? defaultPublicAccessBackend,
    recordAudit: overrides.recordAudit ?? recordAuditEvent,
    publishReceipt:
      overrides.publishReceipt ??
      ((receipt) => realtimeHub.publish({ topic: 'board', type: 'write-op-receipt', payload: receipt })),
  });
}
