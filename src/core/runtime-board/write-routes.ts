import { ProductError, type ProductFailure } from '../../shared/i18n/product-errors.js';
import { log } from '../../shared/log.js';
import { productErrorBody, type ProductErrorBody } from './http-errors.js';
import type { RecordAuditEventInput } from '../../shared/db/audit-events.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import type { AgentGroupDependencies } from '../../shared/db/agent-groups.js';
import type { GroupConfigView } from './group-config-read.js';
import {
  computeGroupConfigConfirm,
  resolveMcpSecrets,
  groupConfigAuditSummary,
  validateGroupConfigInput,
  type NormalizedGroupConfigWrite,
} from '../../shared/runtime-board/group-config-write.js';
import { validateWizardCreateInput, wizardCreateAuditSummary, type WizardCreateInput } from './wizard-create.js';
import { message, type MessageRef } from '../../shared/i18n/messages.js';
import {
  PUBLIC_ACCESS_PATH,
  type PublicAccessState,
  type PublicAccessValues,
  type PublicAccessInputError,
} from '../../shared/runtime-board/public-access-settings.js';

export interface WriteOpReceipt {
  errorCode?: ProductFailure['code'];
  errorMessage?: ProductFailure['message'];
  summaryMessage?: MessageRef;
  action: string;
  status: 'succeeded' | 'failed';
  targetKind: string;
  targetId: string | null;
  sessionId: string | null;
  opId: string | null;
}

export interface DeliveryOpResult {
  sessionFound: boolean;
  touched?: boolean;
}

export interface SuggestedJobOpResult {
  sessionFound: boolean;
}

export interface BackupOpResult {
  ok: boolean;
  severity: string;
  reason: string;
  details?: Record<string, unknown>;
}

export interface BackupStatusEntry {
  name: string;
  sizeBytes: number;
  createdAt: string;
}

export interface BackupStatus {
  backups: BackupStatusEntry[];
}

export interface SpawnPauseStateView {
  paused: boolean;
  reason: string | null;
  actorKind: string;
  actorId: string | null;
  updatedAt: string;
}

export interface StopContainerOpResult {
  sessionFound: boolean;
  stopped?: boolean;
}
export interface CancelCurrentTaskResult {
  sessionFound: boolean;
  cancelled?: boolean;
  current?: boolean;
}

export interface RebuildGroupOpResult {
  groupFound: boolean;
  stoppedCount?: number;
}

export interface WidgetDeleteOpResult {
  widgetFound: boolean;
  alreadyDeleted?: boolean;
  title?: string | null;
}

export interface GroupArchiveOpResult {
  groupFound: boolean;
  archivedAt: string | null;
}

export interface IssueAckOpResult {
  until: string | null;
  reason: string | null;
}

export interface RuntimeBoardWriteBackends {
  cancelDelivery(sessionId: string, messageId: string, reason: string): DeliveryOpResult | Promise<DeliveryOpResult>;
  retryDeliveryNow(sessionId: string, messageId: string): DeliveryOpResult | Promise<DeliveryOpResult>;
  acceptSuggestedJob(sessionId: string, suggestionId: string): Promise<SuggestedJobOpResult>;
  dismissSuggestedJob(sessionId: string, suggestionId: string): Promise<SuggestedJobOpResult>;
  runBackup(): BackupOpResult | Promise<BackupOpResult>;
  getBackupStatus(): BackupStatus | Promise<BackupStatus>;
  getSpawnPauseState(): SpawnPauseStateView | Promise<SpawnPauseStateView>;
  setSpawnPause(
    paused: boolean,
    actorId: string,
    reason: string | null,
  ): SpawnPauseStateView | Promise<SpawnPauseStateView>;
  stopContainer(sessionId: string, reason: string): StopContainerOpResult | Promise<StopContainerOpResult>;
  cancelCurrentTask(sessionId: string, taskId: string, requestId: string): Promise<CancelCurrentTaskResult>;
  rebuildGroupContainers(agentGroupId: string, reason: string): RebuildGroupOpResult | Promise<RebuildGroupOpResult>;
  loadGroupConfig(agentGroupId: string): GroupConfigView | null | Promise<GroupConfigView | null>;
  saveGroupConfig(
    agentGroupId: string,
    value: NormalizedGroupConfigWrite,
    actor: { actorId: string; operationId: string | null },
    expectedRevisionId?: string | null,
  ): GroupConfigSaveResult | void | Promise<GroupConfigSaveResult | void>;
  createAgentViaWizard(value: WizardCreateInput): WizardCreateResult | Promise<WizardCreateResult>;
  loadGroupForDelete(agentGroupId: string): GroupDeleteInfo | null | Promise<GroupDeleteInfo | null>;
  deleteAgentGroupCascade(agentGroupId: string): void | Promise<void>;
  deleteWidget(widgetId: string): WidgetDeleteOpResult | Promise<WidgetDeleteOpResult>;
  setGroupArchived(
    agentGroupId: string,
    archived: boolean,
    reason: string | null,
  ): GroupArchiveOpResult | Promise<GroupArchiveOpResult>;
  setIssueAck(
    issueKey: string,
    until: string | null,
    reason: string | null,
  ): IssueAckOpResult | Promise<IssueAckOpResult>;
}

export interface WizardCreateResult {
  created: boolean;
  agentGroupId: string | null;
  error?: string;
}

export interface GroupDeleteInfo {
  group: Record<string, unknown>;
  name: string;
  folder: string;
  dependencies: AgentGroupDependencies;
  hasLiveContainer: boolean;
}

export interface RuntimeBoardWriteDeps {
  backends: RuntimeBoardWriteBackends;
  publicAccess?: PublicAccessBackend;
  recordAudit: (input: RecordAuditEventInput) => void;
  publishReceipt?: (receipt: WriteOpReceipt) => void;
}

export interface GroupConfigSaveResult {
  revisionId: string | null;
  revisionNumber: number | null;
}

function isRevisionConflict(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.name === 'GroupConfigConflictError' &&
    (err as Error & { reason?: string }).reason === 'stale-revision'
  );
}

export interface PublicAccessBackend {
  state(): PublicAccessState;
  validate(
    origin: unknown,
    port: unknown,
  ): { ok: true; value: PublicAccessValues } | { ok: false; error: PublicAccessInputError };
  store(value: PublicAccessValues, actorId: string, operationId: string): void;
}

export interface WriteRequest {
  method: string;
  pathname: string;
  entry?: 'local' | 'public';
  body: Record<string, unknown>;
  actorId: string;
}

export interface WriteRouteResult {
  status: number;
  body: unknown;
}

const DELIVERY_CANCEL_RE = /^\/api\/runtime-board\/sessions\/([^/]+)\/delivery\/([^/]+)\/cancel$/;
const DELIVERY_RETRY_RE = /^\/api\/runtime-board\/sessions\/([^/]+)\/delivery\/([^/]+)\/retry-now$/;
const SUGGESTED_ACCEPT_RE = /^\/api\/runtime-board\/sessions\/([^/]+)\/suggested-jobs\/([^/]+)\/accept$/;
const SUGGESTED_DISMISS_RE = /^\/api\/runtime-board\/sessions\/([^/]+)\/suggested-jobs\/([^/]+)\/dismiss$/;
const BACKUP_RE = /^\/api\/runtime-board\/backup$/;
const BACKUP_STATUS_RE = /^\/api\/runtime-board\/backup\/status$/;
const SPAWN_PAUSE_RE = /^\/api\/runtime-board\/spawn-pause$/;
const STOP_CONTAINER_RE = /^\/api\/runtime-board\/sessions\/([^/]+)\/stop-container$/;
const CANCEL_CURRENT_TASK_RE = /^\/api\/runtime-board\/sessions\/([^/]+)\/tasks\/([^/]+)\/cancel-current$/;
const PUBLIC_ACCESS_RE = new RegExp(`^${PUBLIC_ACCESS_PATH}$`);
const GROUP_CONFIG_SAVE_RE = /^\/api\/runtime-board\/group-configs\/([^/]+)$/;
const WIZARD_CREATE_RE = /^\/api\/runtime-board\/groups$/;
const GROUP_DELETE_RE = /^\/api\/runtime-board\/groups\/([^/]+)\/delete$/;
const GROUP_REBUILD_RE = /^\/api\/runtime-board\/groups\/([^/]+)\/rebuild$/;
const WIDGET_DELETE_RE = /^\/api\/runtime-board\/widgets\/([^/]+)\/delete$/;
const GROUP_ARCHIVE_RE = /^\/api\/runtime-board\/groups\/([^/]+)\/archive$/;
const ISSUE_ACK_RE = /^\/api\/runtime-board\/issues\/([^/]+)\/ack$/;

export type WriteRoute =
  | { kind: 'delivery-cancel'; sessionId: string; messageId: string }
  | { kind: 'delivery-retry-now'; sessionId: string; messageId: string }
  | { kind: 'suggested-accept'; sessionId: string; suggestionId: string }
  | { kind: 'suggested-dismiss'; sessionId: string; suggestionId: string }
  | { kind: 'backup' }
  | { kind: 'backup-status' }
  | { kind: 'spawn-pause-set' }
  | { kind: 'spawn-pause-status' }
  | { kind: 'stop-container'; sessionId: string }
  | { kind: 'cancel-current-task'; sessionId: string; taskId: string }
  | { kind: 'group-config-save'; agentGroupId: string }
  | { kind: 'wizard-create' }
  | { kind: 'group-delete'; agentGroupId: string }
  | { kind: 'group-rebuild'; agentGroupId: string }
  | { kind: 'widgets-delete'; widgetId: string }
  | { kind: 'group-archive-set'; agentGroupId: string }
  | { kind: 'issue-ack-set'; issueKey: string }
  | { kind: 'public-access-status' }
  | { kind: 'public-access-set' };

type GenericWriteRoute = Exclude<
  WriteRoute,
  | { kind: 'backup-status' }
  | { kind: 'spawn-pause-status' }
  | { kind: 'group-config-save' }
  | { kind: 'wizard-create' }
  | { kind: 'group-delete' }
  | { kind: 'public-access-status' }
  | { kind: 'public-access-set' }
>;

export function matchWriteRoute(method: string, pathname: string): WriteRoute | { methodMismatch: true } | null {
  if (method === 'GET') {
    if (BACKUP_STATUS_RE.test(pathname)) return { kind: 'backup-status' };
    if (SPAWN_PAUSE_RE.test(pathname)) return { kind: 'spawn-pause-status' };
    if (PUBLIC_ACCESS_RE.test(pathname)) return { kind: 'public-access-status' };
    return null;
  }
  if (method !== 'POST') {
    if (isKnownWritePath(pathname)) return { methodMismatch: true };
    return null;
  }
  const cancel = DELIVERY_CANCEL_RE.exec(pathname);
  const cancelTask = CANCEL_CURRENT_TASK_RE.exec(pathname);
  if (cancelTask)
    return {
      kind: 'cancel-current-task',
      sessionId: decodeURIComponent(cancelTask[1]),
      taskId: decodeURIComponent(cancelTask[2]),
    };
  if (cancel) {
    return {
      kind: 'delivery-cancel',
      sessionId: decodeURIComponent(cancel[1]),
      messageId: decodeURIComponent(cancel[2]),
    };
  }
  const retry = DELIVERY_RETRY_RE.exec(pathname);
  if (retry) {
    return {
      kind: 'delivery-retry-now',
      sessionId: decodeURIComponent(retry[1]),
      messageId: decodeURIComponent(retry[2]),
    };
  }
  const accept = SUGGESTED_ACCEPT_RE.exec(pathname);
  if (accept) {
    return {
      kind: 'suggested-accept',
      sessionId: decodeURIComponent(accept[1]),
      suggestionId: decodeURIComponent(accept[2]),
    };
  }
  const dismiss = SUGGESTED_DISMISS_RE.exec(pathname);
  if (dismiss) {
    return {
      kind: 'suggested-dismiss',
      sessionId: decodeURIComponent(dismiss[1]),
      suggestionId: decodeURIComponent(dismiss[2]),
    };
  }
  const groupConfig = GROUP_CONFIG_SAVE_RE.exec(pathname);
  if (groupConfig) {
    return { kind: 'group-config-save', agentGroupId: decodeURIComponent(groupConfig[1]) };
  }
  const groupDelete = GROUP_DELETE_RE.exec(pathname);
  if (groupDelete) {
    return { kind: 'group-delete', agentGroupId: decodeURIComponent(groupDelete[1]) };
  }
  const groupRebuild = GROUP_REBUILD_RE.exec(pathname);
  if (groupRebuild) {
    return { kind: 'group-rebuild', agentGroupId: decodeURIComponent(groupRebuild[1]) };
  }
  const widgetDelete = WIDGET_DELETE_RE.exec(pathname);
  if (widgetDelete) return { kind: 'widgets-delete', widgetId: decodeURIComponent(widgetDelete[1]) };
  const groupArchive = GROUP_ARCHIVE_RE.exec(pathname);
  if (groupArchive) return { kind: 'group-archive-set', agentGroupId: decodeURIComponent(groupArchive[1]) };
  const issueAck = ISSUE_ACK_RE.exec(pathname);
  if (issueAck) return { kind: 'issue-ack-set', issueKey: decodeURIComponent(issueAck[1]) };
  const stop = STOP_CONTAINER_RE.exec(pathname);
  if (stop) return { kind: 'stop-container', sessionId: decodeURIComponent(stop[1]) };
  if (SPAWN_PAUSE_RE.test(pathname)) return { kind: 'spawn-pause-set' };
  if (PUBLIC_ACCESS_RE.test(pathname)) return { kind: 'public-access-set' };
  if (WIZARD_CREATE_RE.test(pathname)) return { kind: 'wizard-create' };
  if (BACKUP_RE.test(pathname)) return { kind: 'backup' };
  return null;
}

function isKnownWritePath(pathname: string): boolean {
  return (
    DELIVERY_CANCEL_RE.test(pathname) ||
    DELIVERY_RETRY_RE.test(pathname) ||
    SUGGESTED_ACCEPT_RE.test(pathname) ||
    SUGGESTED_DISMISS_RE.test(pathname) ||
    GROUP_CONFIG_SAVE_RE.test(pathname) ||
    WIZARD_CREATE_RE.test(pathname) ||
    GROUP_DELETE_RE.test(pathname) ||
    GROUP_REBUILD_RE.test(pathname) ||
    WIDGET_DELETE_RE.test(pathname) ||
    GROUP_ARCHIVE_RE.test(pathname) ||
    ISSUE_ACK_RE.test(pathname) ||
    SPAWN_PAUSE_RE.test(pathname) ||
    STOP_CONTAINER_RE.test(pathname) ||
    CANCEL_CURRENT_TASK_RE.test(pathname) ||
    BACKUP_RE.test(pathname) ||
    PUBLIC_ACCESS_RE.test(pathname)
  );
}

const IDEMPOTENCY_CAP = 500;

export class RuntimeBoardWriteRouter {
  private readonly idempotency = new Map<string, WriteRouteResult>();

  constructor(private readonly deps: RuntimeBoardWriteDeps) {}

  private beginAudit(input: Omit<RecordAuditEventInput, 'status' | 'operationId'>, opId: string | null): string {
    const operationId = opId ?? newId('op');
    this.deps.recordAudit({ ...input, operationId, status: 'requested' });
    return operationId;
  }

  async handle(req: WriteRequest): Promise<WriteRouteResult | null> {
    const route = matchWriteRoute(req.method, req.pathname);
    if (route === null) return null;
    if ('methodMismatch' in route) return { status: 405, body: { ok: false, error: 'method_not_allowed' } };

    if (route.kind === 'backup-status') {
      const status = await this.deps.backends.getBackupStatus();
      return { status: 200, body: { ok: true, ...status } };
    }

    if (route.kind === 'spawn-pause-status') {
      const state = await this.deps.backends.getSpawnPauseState();
      return { status: 200, body: { ok: true, ...state } };
    }

    if (route.kind === 'public-access-status') {
      if (req.entry !== 'local' || !this.deps.publicAccess) return null;
      return { status: 200, body: { ok: true, ...this.deps.publicAccess.state() } };
    }

    const opId = typeof req.body.opId === 'string' && req.body.opId.length > 0 ? req.body.opId : null;
    const cacheKey = opId ? `${route.kind}:${opId}` : null;
    if (cacheKey) {
      const prior = this.idempotency.get(cacheKey);
      if (prior) return prior;
    }

    if (route.kind === 'public-access-set') {
      if (req.entry !== 'local' || !this.deps.publicAccess) return null;
      return this.handlePublicAccessSet(this.deps.publicAccess, req, opId, cacheKey);
    }

    if (route.kind === 'group-config-save') {
      return this.handleGroupConfigSave(route.agentGroupId, req, opId, cacheKey);
    }

    if (route.kind === 'wizard-create') {
      return this.handleWizardCreate(req, opId, cacheKey);
    }

    if (route.kind === 'group-delete') {
      try {
        return await this.handleGroupDelete(route.agentGroupId, req, opId, cacheKey);
      } catch (err) {
        log.warn('Group deletion outcome could not be recorded', { err, agentGroupId: route.agentGroupId });
        return {
          status: 500,
          body: productErrorBody(
            new ProductError('group_delete_outcome_unknown', { group: route.agentGroupId }, { cause: err }),
          ),
        };
      }
    }

    const spec = ROUTE_SPECS[route.kind];
    const targetId = routeTargetId(route);
    const sessionId = 'sessionId' in route ? route.sessionId : null;

    if (spec.requiresConfirm && req.body.confirm !== true) {
      const summaryMessage = spec.confirmationMessage?.(route);
      return {
        status: 200,
        body: {
          requiresConfirm: true,
          summary: spec.summary(route),
          ...(summaryMessage ? { summaryMessage } : {}),
          opId,
        },
      };
    }

    let result: WriteRouteResult;
    try {
      result = await this.execute(route, spec, req, targetId, sessionId, opId);
    } catch (err) {
      if (route.kind !== 'group-archive-set') throw err;
      log.warn('Group archive outcome could not be recorded', { err, agentGroupId: route.agentGroupId });
      const failure =
        err instanceof ProductError
          ? err
          : new ProductError(
              req.body.archived === false ? 'group_unarchive_outcome_unknown' : 'group_archive_outcome_unknown',
              { group: route.agentGroupId },
              { cause: err },
            );
      return { status: 500, body: productErrorBody(failure) };
    }
    if (cacheKey) this.remember(cacheKey, result);
    return result;
  }

  private async handleGroupConfigSave(
    agentGroupId: string,
    req: WriteRequest,
    opId: string | null,
    cacheKey: string | null,
  ): Promise<WriteRouteResult> {
    const current = await this.deps.backends.loadGroupConfig(agentGroupId);
    if (current === null) return { status: 404, body: { ok: false, error: 'group_not_found' } };

    const validated = validateGroupConfigInput(req.body.config);
    if (!validated.ok)
      return {
        status: 400,
        body: { ok: false, error: validated.error, ...(validated.field ? { field: validated.field } : {}) },
      };
    const secrets = resolveMcpSecrets(validated.value, current.container.mcpServers);
    if (!secrets.ok) return { status: 400, body: { ok: false, error: secrets.error, field: secrets.field } };

    const hasExpected = Object.prototype.hasOwnProperty.call(req.body, 'expectedRevisionId');
    const expectedRaw = req.body.expectedRevisionId;
    if (hasExpected && expectedRaw !== null && typeof expectedRaw !== 'string')
      return {
        status: 400,
        body: { ok: false, error: 'expectedRevisionId must be a string or null', field: 'expectedRevisionId' },
      };
    const expectedRevisionId = hasExpected ? (expectedRaw as string | null) : undefined;
    const currentRevisionId = current.revision?.id ?? null;
    if (expectedRevisionId !== undefined && expectedRevisionId !== currentRevisionId)
      return { status: 409, body: { ok: false, error: 'revision_conflict', currentRevisionId } };

    const confirm = computeGroupConfigConfirm(current, validated.value);
    if (confirm.requiresConfirm && req.body.confirm !== true) {
      return {
        status: 200,
        body: { requiresConfirm: true, summary: confirm.summary, changes: confirm.changes, opId },
      };
    }

    let status: number;
    let body: unknown;
    let auditStatus: 'succeeded' | 'failed';
    const operationId = this.beginAudit(
      {
        actorKind: 'user',
        actorId: req.actorId,
        action: 'runtime_board.group_config.save',
        targetKind: 'agent_group',
        targetId: agentGroupId,
        agentGroupId,
        summary: groupConfigAuditSummary(current, validated.value),
        redactionLevel: 'standard',
      },
      opId,
    );
    try {
      const saved = await this.deps.backends.saveGroupConfig(
        agentGroupId,
        validated.value,
        { actorId: req.actorId, operationId },
        expectedRevisionId,
      );
      status = 200;
      body = {
        ok: true,
        effective: 'next-spawn',
        revisionId: saved ? (saved.revisionId ?? currentRevisionId) : currentRevisionId,
        revisionNumber: saved
          ? (saved.revisionNumber ?? current.revision?.number ?? null)
          : (current.revision?.number ?? null),
      };
      auditStatus = 'succeeded';
    } catch (err) {
      if (isRevisionConflict(err)) {
        const latest = await this.deps.backends.loadGroupConfig(agentGroupId);
        status = 409;
        body = { ok: false, error: 'revision_conflict', currentRevisionId: latest?.revision?.id ?? null };
        auditStatus = 'failed';
      } else {
        const message = err instanceof Error ? err.message : String(err);
        status = 500;
        body = { ok: false, error: message };
        auditStatus = 'failed';
      }
    }

    this.deps.recordAudit({
      actorKind: 'user',
      actorId: req.actorId,
      action: 'runtime_board.group_config.save',
      status: auditStatus,
      targetKind: 'agent_group',
      targetId: agentGroupId,
      agentGroupId,
      operationId,
      summary: groupConfigAuditSummary(current, validated.value),
      redactionLevel: 'standard',
    });
    this.deps.publishReceipt?.({
      action: 'runtime_board.group_config.save',
      status: auditStatus,
      targetKind: 'agent_group',
      targetId: agentGroupId,
      sessionId: null,
      opId,
    });

    const result: WriteRouteResult = { status, body };
    if (cacheKey) this.remember(cacheKey, result);
    return result;
  }

  private handlePublicAccessSet(
    backend: PublicAccessBackend,
    req: WriteRequest,
    opId: string | null,
    cacheKey: string | null,
  ): WriteRouteResult {
    const state = backend.state();
    if (state.rehearsal) return { status: 403, body: { ok: false, error: 'public_access_rehearsal' } };
    if (state.fromEnvironment) return { status: 409, body: { ok: false, error: 'public_access_from_environment' } };
    if (state.running) return { status: 409, body: { ok: false, error: 'public_access_enabled' } };
    const checked = backend.validate(req.body.origin, req.body.port);
    if (!checked.ok) return { status: 400, body: { ok: false, error: checked.error } };
    const { value } = checked;
    if (req.body.confirm !== true) {
      return { status: 200, body: { requiresConfirm: true, origin: value.origin, port: value.port, opId } };
    }
    const action = 'runtime_board.public_access.set';
    const summary = `Public access ${value.origin} port ${value.port}, effective after restart`;
    const operationId = this.beginAudit(
      {
        actorKind: 'user',
        actorId: req.actorId,
        action,
        targetKind: 'public_access',
        targetId: null,
        summary,
        redactionLevel: 'standard',
      },
      opId,
    );
    let result: WriteRouteResult;
    let auditStatus: 'succeeded' | 'failed';
    try {
      backend.store(value, req.actorId, operationId);
      result = {
        status: 200,
        body: { ok: true, effective: 'host-restart', origin: value.origin, port: value.port },
      };
      auditStatus = 'succeeded';
    } catch (err) {
      log.warn('Public access setting could not be stored', { err });
      result = { status: 500, body: { ok: false, error: 'public_access_store_failed' } };
      auditStatus = 'failed';
    }
    this.deps.recordAudit({
      actorKind: 'user',
      actorId: req.actorId,
      action,
      status: auditStatus,
      targetKind: 'public_access',
      targetId: null,
      operationId,
      summary,
      redactionLevel: 'standard',
    });
    this.deps.publishReceipt?.({
      action,
      status: auditStatus,
      targetKind: 'public_access',
      targetId: null,
      sessionId: null,
      opId,
    });
    if (cacheKey) this.remember(cacheKey, result);
    return result;
  }

  private async handleWizardCreate(
    req: WriteRequest,
    opId: string | null,
    cacheKey: string | null,
  ): Promise<WriteRouteResult> {
    const validated = validateWizardCreateInput(req.body.config);
    if (!validated.ok) return { status: 400, body: { ok: false, error: validated.error } };

    let status: number;
    let body: unknown;
    let auditStatus: 'succeeded' | 'failed';
    let createdId: string | null = null;
    const operationId = this.beginAudit(
      {
        actorKind: 'user',
        actorId: req.actorId,
        action: 'runtime_board.agent_group.create',
        targetKind: 'agent_group',
        targetId: null,
        summary: wizardCreateAuditSummary(validated.value),
        redactionLevel: 'standard',
      },
      opId,
    );
    try {
      const res = await this.deps.backends.createAgentViaWizard(validated.value);
      if (!res.created) {
        status = 409;
        body = { ok: false, error: res.error ?? 'agent group already exists' };
        auditStatus = 'failed';
      } else {
        createdId = res.agentGroupId;
        status = 201;
        body = { ok: true, agentGroupId: res.agentGroupId, effective: 'next-spawn' };
        auditStatus = 'succeeded';
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      status = 500;
      body = { ok: false, error: message };
      auditStatus = 'failed';
    }

    this.deps.recordAudit({
      actorKind: 'user',
      actorId: req.actorId,
      action: 'runtime_board.agent_group.create',
      status: auditStatus,
      targetKind: 'agent_group',
      targetId: createdId,
      agentGroupId: createdId,
      operationId,
      summary: wizardCreateAuditSummary(validated.value),
      redactionLevel: 'standard',
    });
    this.deps.publishReceipt?.({
      action: 'runtime_board.agent_group.create',
      status: auditStatus,
      targetKind: 'agent_group',
      targetId: createdId,
      sessionId: null,
      opId,
    });

    const result: WriteRouteResult = { status, body };
    if (cacheKey) this.remember(cacheKey, result);
    return result;
  }

  private async handleGroupDelete(
    agentGroupId: string,
    req: WriteRequest,
    opId: string | null,
    cacheKey: string | null,
  ): Promise<WriteRouteResult> {
    let info: GroupDeleteInfo | null;
    try {
      info = await this.deps.backends.loadGroupForDelete(agentGroupId);
    } catch (err) {
      const failure = productErrorBody(
        new ProductError('group_delete_check_failed', { group: agentGroupId }, { cause: err }),
      );
      log.warn('Group deletion precondition check failed', { err, agentGroupId });
      return { status: 500, body: failure };
    }
    if (info === null)
      return {
        status: 404,
        body: {
          ...productErrorBody(new ProductError('group_not_found', { group: agentGroupId })),
          error: 'group_not_found',
        },
      };

    if (info.hasLiveContainer) {
      return {
        status: 409,
        body: {
          ...productErrorBody(new ProductError('group_has_live_container', { group: agentGroupId })),
          error: 'group_has_live_container',
          detail: 'This group has a running container. Stop it first (stop-container), then delete.',
          detailMessage: message('groups.deleteLiveContainer', {}),
        },
      };
    }

    if (req.body.confirm !== true) {
      return {
        status: 200,
        body: {
          requiresConfirm: true,
          summary: groupDeleteConfirmSummary(info),
          summaryMessage: groupDeleteConfirmMessage(info),
          opId,
        },
      };
    }

    let status: number;
    let body: unknown;
    let auditStatus: 'succeeded' | 'failed';
    let failure: ProductErrorBody | undefined;
    const summaryMessage = groupDeleteConfirmMessage(info);
    let operationId: string;
    try {
      operationId = this.beginAudit(
        {
          actorKind: 'user',
          actorId: req.actorId,
          action: 'runtime_board.agent_group.delete',
          targetKind: 'agent_group',
          targetId: agentGroupId,
          agentGroupId,
          summary: groupDeleteAuditSummary(info, 'requested'),
          metadata: {
            group: info.group,
            dependencies: info.dependencies,
            deletionScopeMessage: summaryMessage,
          },
          redactionLevel: 'standard',
        },
        opId,
      );
    } catch (err) {
      log.warn('Group deletion audit intent failed', { err, agentGroupId });
      return {
        status: 500,
        body: productErrorBody(new ProductError('group_delete_check_failed', { group: agentGroupId }, { cause: err })),
      };
    }
    try {
      await this.deps.backends.deleteAgentGroupCascade(agentGroupId);
      status = 200;
      body = {
        ok: true,
        deleted: true,
        summaryMessage: message('groups.deleteSucceeded', { name: info.name, folder: info.folder }),
      };
      auditStatus = 'succeeded';
    } catch (err) {
      failure = productErrorBody(new ProductError('group_delete_failed', { group: agentGroupId }, { cause: err }));
      log.warn('Group deletion cascade failed', { err, agentGroupId, errorCode: failure.errorCode });
      status = 500;
      body = failure;
      auditStatus = 'failed';
    }

    this.deps.recordAudit({
      actorKind: 'user',
      actorId: req.actorId,
      action: 'runtime_board.agent_group.delete',
      status: auditStatus,
      targetKind: 'agent_group',
      targetId: agentGroupId,
      agentGroupId,
      operationId,
      summary: groupDeleteAuditSummary(info, auditStatus),
      metadata: {
        group: info.group,
        dependencies: info.dependencies,
        deletionScopeMessage: summaryMessage,
        ...(failure ? { errorCode: failure.errorCode, errorMessage: failure.errorMessage } : {}),
      },
      redactionLevel: 'standard',
    });
    this.deps.publishReceipt?.({
      action: 'runtime_board.agent_group.delete',
      status: auditStatus,
      targetKind: 'agent_group',
      targetId: agentGroupId,
      sessionId: null,
      opId,
      ...(failure
        ? { errorCode: failure.errorCode, errorMessage: failure.errorMessage }
        : { summaryMessage: message('groups.deleteSucceeded', { name: info.name, folder: info.folder }) }),
    });

    const result: WriteRouteResult = { status, body };
    if (cacheKey) this.remember(cacheKey, result);
    return result;
  }

  private async execute(
    route: GenericWriteRoute,
    spec: RouteSpec,
    req: WriteRequest,
    targetId: string | null,
    sessionId: string | null,
    opId: string | null,
  ): Promise<WriteRouteResult> {
    let operationId: string;
    try {
      operationId = this.beginAudit(
        {
          actorKind: 'user',
          actorId: req.actorId,
          action: spec.action,
          targetKind: spec.targetKind,
          targetId,
          sessionId,
          summary: spec.summary(route),
          redactionLevel: 'standard',
        },
        opId,
      );
    } catch (err) {
      if (route.kind !== 'group-archive-set') throw err;
      throw new ProductError(
        req.body.archived === false ? 'group_unarchive_failed' : 'group_archive_failed',
        { group: route.agentGroupId },
        { cause: err },
      );
    }
    let outcome: {
      status: number;
      body: unknown;
      auditStatus: 'succeeded' | 'failed';
      summary?: string;
      failure?: ProductErrorBody;
      summaryMessage?: MessageRef;
    };
    try {
      outcome = await this.runOp(route, req);
    } catch (err) {
      const failure = productErrorBody(
        route.kind === 'widgets-delete' && !(err instanceof ProductError)
          ? new ProductError('tools_widget_delete_failed', {}, { cause: err })
          : route.kind === 'group-archive-set' && !(err instanceof ProductError)
            ? new ProductError(
                req.body.archived === false ? 'group_unarchive_failed' : 'group_archive_failed',
                { group: route.agentGroupId },
                { cause: err },
              )
            : err,
      );
      log.warn('Runtime board write operation failed', { err, errorCode: failure.errorCode });
      outcome = { status: 500, body: failure, auditStatus: 'failed', summary: failure.error, failure };
    }

    this.deps.recordAudit({
      actorKind: 'user',
      actorId: req.actorId,
      action: spec.action,
      status: outcome.auditStatus,
      targetKind: spec.targetKind,
      targetId,
      sessionId,
      operationId,
      summary: outcome.summary ?? spec.summary(route),
      metadata: operationPresentation(outcome.failure, outcome.summaryMessage),
      redactionLevel: 'standard',
    });

    this.deps.publishReceipt?.({
      action: spec.action,
      status: outcome.auditStatus,
      targetKind: spec.targetKind,
      targetId,
      sessionId,
      opId,
      ...(outcome.failure ? { errorCode: outcome.failure.errorCode, errorMessage: outcome.failure.errorMessage } : {}),
      ...(outcome.summaryMessage ? { summaryMessage: outcome.summaryMessage } : {}),
    });

    return { status: outcome.status, body: outcome.body };
  }

  private async runOp(
    route: GenericWriteRoute,
    req: WriteRequest,
  ): Promise<{
    status: number;
    body: unknown;
    auditStatus: 'succeeded' | 'failed';
    summary?: string;
    failure?: ProductErrorBody;
    summaryMessage?: MessageRef;
  }> {
    switch (route.kind) {
      case 'delivery-cancel': {
        const reason = typeof req.body.reason === 'string' ? req.body.reason : 'operator cancelled (runtime board)';
        const res = await this.deps.backends.cancelDelivery(route.sessionId, route.messageId, reason);
        if (!res.sessionFound) return notFound('session_not_found');
        return {
          status: 200,
          body: {
            ok: true,
            summary: `Processed cancellation request for delivery ${route.messageId} in session ${route.sessionId}.`,
            summaryMessage: message('operation.result.deliveryCancel', {
              session: route.sessionId,
              message: route.messageId,
            }),
          },
          auditStatus: 'succeeded',
        };
      }
      case 'delivery-retry-now': {
        const res = await this.deps.backends.retryDeliveryNow(route.sessionId, route.messageId);
        if (!res.sessionFound) return notFound('session_not_found');
        return {
          status: 200,
          body: {
            ok: true,
            retried: res.touched === true,
            summary:
              res.touched === true
                ? `Reset retry time for delivery ${route.messageId} in session ${route.sessionId}.`
                : `No retry record changed for delivery ${route.messageId} in session ${route.sessionId}; it may already be due or no matching record exists.`,
            summaryMessage:
              res.touched === true
                ? message('operation.result.deliveryRetry', { session: route.sessionId, message: route.messageId })
                : message('operation.result.deliveryRetryUnchanged', {
                    session: route.sessionId,
                    message: route.messageId,
                  }),
          },
          auditStatus: 'succeeded',
        };
      }
      case 'suggested-accept': {
        const res = await this.deps.backends.acceptSuggestedJob(route.sessionId, route.suggestionId);
        if (!res.sessionFound) return notFound('session_not_found');
        return { status: 200, body: { ok: true }, auditStatus: 'succeeded' };
      }
      case 'suggested-dismiss': {
        const res = await this.deps.backends.dismissSuggestedJob(route.sessionId, route.suggestionId);
        if (!res.sessionFound) return notFound('session_not_found');
        return { status: 200, body: { ok: true }, auditStatus: 'succeeded' };
      }
      case 'backup': {
        const res = await this.deps.backends.runBackup();
        if (res.severity === 'block' || !res.ok) {
          return {
            status: 500,
            body: { ok: false, error: res.reason, details: res.details },
            auditStatus: 'failed',
            summary: res.reason,
          };
        }
        return {
          status: 200,
          body: { ok: true, severity: res.severity, reason: res.reason, details: res.details },
          auditStatus: 'succeeded',
          summary: res.reason,
        };
      }
      case 'widgets-delete': {
        const res = await this.deps.backends.deleteWidget(route.widgetId);
        if (!res.widgetFound)
          return {
            status: 404,
            body: { ...productErrorBody(new ProductError('tools_widget_not_found', {})), error: 'widget_not_found' },
            auditStatus: 'failed',
            summary: 'widget_not_found',
          };
        return {
          status: 200,
          body: { ok: true, alreadyDeleted: res.alreadyDeleted === true },
          auditStatus: 'succeeded',
          summary: res.alreadyDeleted
            ? `Widget ${route.widgetId} was already deleted (no-op).`
            : `Deleted widget ${route.widgetId}${res.title ? ` ("${res.title}")` : ''}: html + png cache cleared, tombstone retained.`,
        };
      }
      case 'spawn-pause-set': {
        const on = req.body.on;
        if (typeof on !== 'boolean') {
          return {
            status: 400,
            body: { ok: false, error: '`on` must be a boolean' },
            auditStatus: 'failed',
            summary: `Rejected spawn-pause: 'on' must be a boolean.`,
          };
        }
        const reason = typeof req.body.reason === 'string' && req.body.reason.length > 0 ? req.body.reason : null;
        const state = await this.deps.backends.setSpawnPause(on, req.actorId, reason);
        return {
          status: 200,
          body: { ok: true, ...state },
          auditStatus: 'succeeded',
          summary: `Global spawn ${on ? 'paused' : 'resumed'}${reason ? ` (${reason})` : ''}.`,
        };
      }
      case 'stop-container': {
        const reason =
          typeof req.body.reason === 'string' && req.body.reason.length > 0
            ? req.body.reason
            : 'operator stopped container (runtime board)';
        const res = await this.deps.backends.stopContainer(route.sessionId, reason);
        if (!res.sessionFound) return notFound('session_not_found');
        const summary = res.stopped
          ? `Stopped the live container for session ${route.sessionId}.`
          : `Stop requested for session ${route.sessionId}: no live container was running.`;
        return {
          status: 200,
          body: {
            ok: true,
            stopped: res.stopped === true,
            summary,
            summaryMessage: res.stopped
              ? message('operation.result.stopContainer', { session: route.sessionId })
              : message('operation.result.stopContainerIdle', { session: route.sessionId }),
          },
          auditStatus: 'succeeded',
          summary,
        };
      }
      case 'cancel-current-task': {
        const result = await this.deps.backends.cancelCurrentTask(
          route.sessionId,
          route.taskId,
          typeof req.body.opId === 'string' && req.body.opId ? req.body.opId : newId('cancel'),
        );
        if (!result.sessionFound) return notFound('session_not_found');
        const summary = result.cancelled
          ? '这次后台运行已取消；系列保留，已完成写入未回滚。'
          : '目标任务已不在执行，没有取消其他回合。';
        return {
          status: 200,
          body: {
            ok: true,
            ...result,
            summary,
            summaryMessage: result.cancelled
              ? message('operation.result.cancelCurrentTask', {})
              : message('operation.result.cancelCurrentTaskIdle', {}),
          },
          auditStatus: 'succeeded',
          summary,
        };
      }
      case 'group-rebuild': {
        const reason =
          typeof req.body.reason === 'string' && req.body.reason.length > 0
            ? req.body.reason
            : 'operator rebuilt group config (runtime board)';
        const res = await this.deps.backends.rebuildGroupContainers(route.agentGroupId, reason);
        if (!res.groupFound) return notFound('group_not_found');
        const stopped = res.stoppedCount ?? 0;
        const summary =
          stopped > 0
            ? `Rebuilt group ${route.agentGroupId}: stopped ${stopped} running container(s); each respawns with the saved config on next activity.`
            : `Rebuild requested for group ${route.agentGroupId}: no running container to stop (saved config takes effect on next spawn).`;
        return {
          status: 200,
          body: {
            ok: true,
            stoppedCount: stopped,
            summary,
            summaryMessage:
              stopped > 0
                ? message('operation.result.groupRebuild', { group: route.agentGroupId, count: stopped })
                : message('operation.result.groupRebuildIdle', { group: route.agentGroupId }),
          },
          auditStatus: 'succeeded',
          summary,
        };
      }
      case 'group-archive-set': {
        const archived = req.body.archived;
        if (typeof archived !== 'boolean') {
          const failure = {
            ...productErrorBody(new ProductError('group_archive_invalid', {})),
            error: '`archived` must be a boolean',
          };
          return {
            status: 400,
            body: failure,
            failure,
            auditStatus: 'failed',
            summary: `Rejected archive-set for group ${route.agentGroupId}: 'archived' must be a boolean.`,
          };
        }
        const reason = typeof req.body.reason === 'string' && req.body.reason.length > 0 ? req.body.reason : null;
        const res = await this.deps.backends.setGroupArchived(route.agentGroupId, archived, reason);
        if (!res.groupFound) {
          const failure = {
            ...productErrorBody(new ProductError('group_not_found', { group: route.agentGroupId })),
            error: 'group_not_found',
          };
          return { ...notFound('group_not_found'), body: failure, failure };
        }
        const verb = archived ? 'Archived' : 'Unarchived';
        const summaryMessage = message(archived ? 'groups.archiveSucceeded' : 'groups.unarchiveSucceeded', {
          group: route.agentGroupId,
        });
        return {
          status: 200,
          body: { ok: true, archived, archivedAt: res.archivedAt, summaryMessage },
          summaryMessage,
          auditStatus: 'succeeded',
          summary: `${verb} group ${route.agentGroupId}${reason ? ` (${reason})` : ''}.`,
        };
      }
      case 'issue-ack-set': {
        const until = req.body.until;
        if (until !== null && typeof until !== 'string') {
          return {
            status: 400,
            body: { ok: false, error: '`until` must be an ISO date string or null (to clear)' },
            auditStatus: 'failed',
            summary: `Rejected issue-ack-set for issue ${route.issueKey}: 'until' must be a string or null.`,
          };
        }
        const reason = typeof req.body.reason === 'string' && req.body.reason.length > 0 ? req.body.reason : null;
        const res = await this.deps.backends.setIssueAck(route.issueKey, until, reason);
        const verb = until === null ? 'Cleared' : 'Set';
        const summary = `${verb} operator ack for issue ${route.issueKey}${res.until ? ` until ${res.until}` : ''}${reason ? ` (${reason})` : ''}.`;
        const summaryMessage =
          res.until === null
            ? res.reason
              ? message('operation.result.issueAckClearedReason', { issue: route.issueKey, reason: res.reason })
              : message('operation.result.issueAckCleared', { issue: route.issueKey })
            : res.reason
              ? message('operation.result.issueAckSetReason', {
                  issue: route.issueKey,
                  until: res.until,
                  reason: res.reason,
                })
              : message('operation.result.issueAckSet', { issue: route.issueKey, until: res.until });
        return {
          status: 200,
          body: { ok: true, until: res.until, reason: res.reason, summary, summaryMessage },
          auditStatus: 'succeeded',
          summary,
        };
      }
    }
  }

  private remember(opId: string, result: WriteRouteResult): void {
    if (this.idempotency.size >= IDEMPOTENCY_CAP) {
      const oldest = this.idempotency.keys().next().value;
      if (oldest !== undefined) this.idempotency.delete(oldest);
    }
    this.idempotency.set(opId, result);
  }
}

function notFound(error: string): {
  status: number;
  body: unknown;
  auditStatus: 'failed';
  summary: string;
} {
  return { status: 404, body: { ok: false, error }, auditStatus: 'failed', summary: error };
}

function groupDeleteConfirmSummary(info: GroupDeleteInfo): string {
  const d = info.dependencies;
  const parts: string[] = [
    `将永久删除组「${info.name}」(folder ${info.folder})及其中央登记`,
    `${d.sessions} 条会话记录`,
    `${d.boundChannels} 个话题绑定`,
    `${d.logicalChannels} 个逻辑频道`,
    `${d.members} 个成员/${d.scopedRoles} 个作用域角色`,
    `${d.destinationsOutbound + d.destinationsInbound} 条 a2a destination`,
  ];
  return (
    `${parts.join(',')}。此操作不可撤销。` +
    `磁盘转录保留于 data/v2-sessions/${info.folder}/;chronicle 事实、NMEM 记忆、` +
    `audit 留痕、groups/${info.folder}/ 提示文件均保留(即归档)。`
  );
}

function groupDeleteConfirmMessage(info: GroupDeleteInfo) {
  const d = info.dependencies;
  return message('groups.deleteConfirmSummary', {
    name: info.name,
    folder: info.folder,
    sessionFolder: info.folder,
    promptFolder: info.folder,
    sessions: d.sessions,
    boundChannels: d.boundChannels,
    logicalChannels: d.logicalChannels,
    members: d.members,
    scopedRoles: d.scopedRoles,
    destinations: d.destinationsOutbound + d.destinationsInbound,
  });
}

function groupDeleteAuditSummary(info: GroupDeleteInfo, phase: 'requested' | 'succeeded' | 'failed'): string {
  const d = info.dependencies;
  const verb =
    phase === 'requested'
      ? 'Requested deletion of agent group'
      : phase === 'failed'
        ? 'FAILED to delete agent group'
        : 'Deleted agent group';
  const fate =
    phase === 'requested' ? 'to be removed' : phase === 'failed' ? 'left in place (cascade rolled back)' : 'removed';
  return (
    `${verb} "${info.name}" (folder ${info.folder}): ` +
    `${d.sessions} sessions, ${d.boundChannels} bindings, ${d.logicalChannels} logical channels, ` +
    `${d.members} members, ${d.scopedRoles} scoped roles, ` +
    `${d.destinationsOutbound + d.destinationsInbound} destinations ${fate}. ` +
    `Disk transcripts / chronicle / NMEM / audit retained.`
  );
}

interface RouteSpec {
  action: string;
  targetKind: string;
  requiresConfirm: boolean;
  summary: (route: GenericWriteRoute) => string;
  confirmationMessage?: (route: GenericWriteRoute) => MessageRef | undefined;
}

function routeTargetId(route: GenericWriteRoute): string | null {
  switch (route.kind) {
    case 'delivery-cancel':
    case 'delivery-retry-now':
      return route.messageId;
    case 'suggested-accept':
    case 'suggested-dismiss':
      return route.suggestionId;
    case 'stop-container':
      return route.sessionId;
    case 'cancel-current-task':
      return route.taskId;
    case 'group-rebuild':
    case 'group-archive-set':
      return route.agentGroupId;
    case 'widgets-delete':
      return route.widgetId;
    case 'issue-ack-set':
      return route.issueKey;
    default:
      return null;
  }
}

const ROUTE_SPECS: Record<GenericWriteRoute['kind'], RouteSpec> = {
  'delivery-cancel': {
    action: 'runtime_board.delivery.cancel',
    targetKind: 'delivery',
    requiresConfirm: true,
    summary: (r) =>
      r.kind === 'delivery-cancel'
        ? `Permanently cancel delivery ${r.messageId} in session ${r.sessionId}. This cannot be undone.`
        : '',
    confirmationMessage: (r) =>
      r.kind === 'delivery-cancel'
        ? message('operation.confirm.deliveryCancel', { session: r.sessionId, message: r.messageId })
        : undefined,
  },
  'delivery-retry-now': {
    action: 'runtime_board.delivery.retry_now',
    targetKind: 'delivery',
    requiresConfirm: false,
    summary: (r) =>
      r.kind === 'delivery-retry-now' ? `Retry delivery ${r.messageId} now (session ${r.sessionId}).` : '',
  },
  'suggested-accept': {
    action: 'runtime_board.suggested_job.accept',
    targetKind: 'suggested_job',
    requiresConfirm: false,
    summary: (r) =>
      r.kind === 'suggested-accept' ? `Accept suggested job ${r.suggestionId} (session ${r.sessionId}).` : '',
  },
  'suggested-dismiss': {
    action: 'runtime_board.suggested_job.dismiss',
    targetKind: 'suggested_job',
    requiresConfirm: false,
    summary: (r) =>
      r.kind === 'suggested-dismiss' ? `Dismiss suggested job ${r.suggestionId} (session ${r.sessionId}).` : '',
  },
  backup: {
    action: 'runtime_board.backup',
    targetKind: 'backup',
    requiresConfirm: true,
    summary: () => 'Trigger a full backup (central DB + session DBs + config). This is I/O heavy and may take a while.',
  },
  'spawn-pause-set': {
    action: 'runtime_board.spawn_pause.set',
    targetKind: 'spawn_pause',
    requiresConfirm: false,
    summary: () => 'Toggle the global spawn pause.',
  },
  'stop-container': {
    action: 'runtime_board.session.stop_container',
    targetKind: 'session',
    requiresConfirm: true,
    summary: (r) =>
      r.kind === 'stop-container'
        ? `Stop the live container for session ${r.sessionId}. This interrupts any in-flight turn.`
        : '',
    confirmationMessage: (r) =>
      r.kind === 'stop-container' ? message('operation.confirm.stopContainer', { session: r.sessionId }) : undefined,
  },
  'cancel-current-task': {
    action: 'runtime_board.task.cancel_current',
    targetKind: 'task',
    requiresConfirm: true,
    summary: () => '取消这次后台运行，不取消整个系列。已经提交的写入不会回滚；排队的聊天将继续处理。',
    confirmationMessage: () => message('operation.confirm.cancelCurrentTask', {}),
  },
  'group-rebuild': {
    action: 'runtime_board.group.rebuild',
    targetKind: 'agent_group',
    requiresConfirm: true,
    summary: (r) =>
      r.kind === 'group-rebuild'
        ? `Restart running container(s) for group ${r.agentGroupId} — they respawn with the saved config. This interrupts any in-flight turn.`
        : '',
    confirmationMessage: (r) =>
      r.kind === 'group-rebuild' ? message('operation.confirm.groupRebuild', { group: r.agentGroupId }) : undefined,
  },
  'widgets-delete': {
    action: 'runtime_board.widgets.delete',
    targetKind: 'widget',
    requiresConfirm: true,
    confirmationMessage: (r) =>
      r.kind === 'widgets-delete' ? message('tools.deleteScope', { id: r.widgetId }) : undefined,
    summary: (r) =>
      r.kind === 'widgets-delete'
        ? `删除可视化组件 ${r.widgetId}:HTML 与缓存图像将被清除且不可恢复;历史会话中的引用会显示为「已删除」。仅保留 id 与元数据供审计。`
        : '',
  },
  'group-archive-set': {
    action: 'runtime_board.group.archive_set',
    targetKind: 'agent_group',
    requiresConfirm: false,
    summary: (r) => (r.kind === 'group-archive-set' ? `Toggle archive state for group ${r.agentGroupId}.` : ''),
  },
  'issue-ack-set': {
    action: 'runtime_board.issue.ack_set',
    targetKind: 'issue',
    requiresConfirm: false,
    summary: (r) => (r.kind === 'issue-ack-set' ? `Set or clear the operator ack for issue ${r.issueKey}.` : ''),
  },
};

function operationPresentation(
  failure?: ProductErrorBody,
  summaryMessage?: MessageRef,
): Record<string, unknown> | undefined {
  if (!failure && !summaryMessage) return undefined;
  const metadata: Record<string, unknown> = {};
  if (failure) {
    metadata.errorCode = failure.errorCode;
    metadata.errorMessage = failure.errorMessage;
  }
  if (summaryMessage) metadata.summaryMessage = summaryMessage;
  return metadata;
}
