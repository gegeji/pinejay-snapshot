import { getDb } from './connection.js';
import type { AuditActorKind, AuditEvent, AuditRedactionLevel, AuditStatus } from '../types.js';
import { newId } from '../contracts/shared/ids.js';

const MAX_DIFF_CHARS = 32 * 1024;
const DEFAULT_AUDIT_LIMIT = 100;
const MAX_AUDIT_LIMIT = 1000;

export interface RecordAuditEventInput {
  actorKind: AuditActorKind;
  actorId: string;
  actorDisplay?: string | null;
  action: string;
  status: AuditStatus;
  targetKind: string;
  targetId?: string | null;
  targetPath?: string | null;
  targetLabel?: string | null;
  operationId?: string | null;
  causationId?: string | null;
  sessionId?: string | null;
  agentGroupId?: string | null;
  messagingGroupId?: string | null;
  userId?: string | null;
  summary?: string | null;
  beforeDiff?: string | null;
  afterDiff?: string | null;
  beforeHash?: string | null;
  afterHash?: string | null;
  artifactPath?: string | null;
  metadata?: Record<string, unknown>;
  redactionLevel?: AuditRedactionLevel;
  timestamp?: string;
}

export interface AuditEventQuery {
  limit?: number;
  operationId?: string;
  operationIdPrefix?: string;
  sessionId?: string;
  agentGroupId?: string;
  status?: AuditStatus;
}

function auditId(): string {
  return newId('audit');
}

function operationId(): string {
  return newId('op');
}

function truncateDiff(value: string | null | undefined): { value: string | null; truncated: boolean } {
  if (value == null) return { value: null, truncated: false };
  if (value.length <= MAX_DIFF_CHARS) return { value, truncated: false };
  return {
    value: `${value.slice(0, MAX_DIFF_CHARS)}\n[truncated ${value.length - MAX_DIFF_CHARS} chars]`,
    truncated: true,
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_AUDIT_LIMIT;
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isInteger(limit)) return DEFAULT_AUDIT_LIMIT;
  return Math.min(limit, MAX_AUDIT_LIMIT);
}

function metadataJson(inputMetadata: Record<string, unknown> | undefined, truncated: boolean): string {
  const fallbackMetadata = (message: string): string =>
    JSON.stringify({
      __audit_metadata_error: message,
      ...(truncated ? { __audit_truncated: true } : {}),
    });

  try {
    const metadata = { ...(inputMetadata ?? {}) };
    if (truncated) metadata.__audit_truncated = true;
    const serialized = JSON.stringify(metadata);
    if (typeof serialized === 'string') return serialized;
    return fallbackMetadata('metadata serialized to non-string');
  } catch (err) {
    return fallbackMetadata(errorMessage(err));
  }
}

export function recordAuditEvent(input: RecordAuditEventInput): AuditEvent {
  const before = truncateDiff(input.beforeDiff);
  const after = truncateDiff(input.afterDiff);
  const hasTruncatedDiff = before.truncated || after.truncated;

  const row = {
    id: auditId(),
    timestamp: input.timestamp ?? new Date().toISOString(),
    actor_kind: input.actorKind,
    actor_id: input.actorId,
    actor_display: input.actorDisplay ?? null,
    action: input.action,
    status: input.status,
    target_kind: input.targetKind,
    target_id: input.targetId ?? null,
    target_path: input.targetPath ?? null,
    target_label: input.targetLabel ?? null,
    operation_id: input.operationId ?? null,
    causation_id: input.causationId ?? null,
    session_id: input.sessionId ?? null,
    agent_group_id: input.agentGroupId ?? null,
    messaging_group_id: input.messagingGroupId ?? null,
    user_id: input.userId ?? null,
    summary: input.summary ?? null,
    before_diff: before.value,
    after_diff: after.value,
    before_hash: input.beforeHash ?? null,
    after_hash: input.afterHash ?? null,
    artifact_path: input.artifactPath ?? null,
    metadata_json: metadataJson(input.metadata, hasTruncatedDiff),
    redaction_level: input.redactionLevel ?? 'standard',
    created_at: new Date().toISOString(),
  } satisfies AuditEvent;

  getDb()
    .prepare(
      `INSERT INTO audit_events (
        id, timestamp, actor_kind, actor_id, actor_display, action, status,
        target_kind, target_id, target_path, target_label, operation_id, causation_id,
        session_id, agent_group_id, messaging_group_id, user_id, summary,
        before_diff, after_diff, before_hash, after_hash, artifact_path,
        metadata_json, redaction_level, created_at
      ) VALUES (
        @id, @timestamp, @actor_kind, @actor_id, @actor_display, @action, @status,
        @target_kind, @target_id, @target_path, @target_label, @operation_id, @causation_id,
        @session_id, @agent_group_id, @messaging_group_id, @user_id, @summary,
        @before_diff, @after_diff, @before_hash, @after_hash, @artifact_path,
        @metadata_json, @redaction_level, @created_at
      )`,
    )
    .run(row);

  return row;
}

export async function runAuditedOperation<T>(
  base: Omit<RecordAuditEventInput, 'status'> & { operationId?: string | null },
  fn: () => Promise<T> | T,
): Promise<T> {
  const opId = base.operationId ?? operationId();
  recordAuditEvent({ ...base, operationId: opId, status: 'requested' });
  try {
    const result = await fn();
    recordAuditEvent({ ...base, operationId: opId, status: 'succeeded' });
    return result;
  } catch (err) {
    recordAuditEvent({
      ...base,
      operationId: opId,
      status: 'failed',
      summary: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

export function getAuditEvents(query: AuditEventQuery = {}): AuditEvent[] {
  const where: string[] = [];
  const params: Record<string, unknown> = {};
  if (query.operationId) {
    where.push('operation_id = @operationId');
    params.operationId = query.operationId;
  }
  if (query.operationIdPrefix) {
    where.push('substr(operation_id, 1, length(@operationIdPrefix)) = @operationIdPrefix');
    params.operationIdPrefix = query.operationIdPrefix;
  }
  if (query.sessionId) {
    where.push('session_id = @sessionId');
    params.sessionId = query.sessionId;
  }
  if (query.agentGroupId) {
    where.push('agent_group_id = @agentGroupId');
    params.agentGroupId = query.agentGroupId;
  }
  if (query.status) {
    where.push('status = @status');
    params.status = query.status;
  }

  params.limit = normalizeLimit(query.limit);
  const sql = `SELECT * FROM audit_events${
    where.length ? ` WHERE ${where.join(' AND ')}` : ''
  } ORDER BY timestamp DESC, rowid DESC LIMIT @limit`;
  return getDb().prepare(sql).all(params) as AuditEvent[];
}

export function getAuditEventsForTarget(targetKind: string, targetId: string, limit?: number): AuditEvent[] {
  return getDb()
    .prepare(
      `SELECT * FROM audit_events
        WHERE target_kind = ? AND target_id = ?
        ORDER BY timestamp DESC, rowid DESC
        LIMIT ?`,
    )
    .all(targetKind, targetId, normalizeLimit(limit)) as AuditEvent[];
}
