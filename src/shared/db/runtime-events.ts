import fs from 'fs';
import path from 'path';

import { getDb } from './connection.js';
import type { RuntimeEventDetail, RuntimeEventSeverity } from '../contracts/shared/runtime-event-kinds.js';
import { newId } from '../contracts/shared/ids.js';

export const RUNTIME_EVENTS_RETENTION_DAYS = 30;

const SUMMARY_HARD_LIMIT = 500;
const QUERY_DEFAULT_LIMIT = 200;
const QUERY_MAX_LIMIT = 1000;
const HARVEST_BATCH_SIZE = 200;

export type RuntimeEventId = string;

export interface RecordRuntimeEventInput {
  severity: RuntimeEventSeverity;
  summary: string;
  agentGroupId?: string | null;
  sessionId?: string | null;
  taskId?: string | null;
  causationId?: RuntimeEventId | null;
  occurredAt?: string;
  detail: RuntimeEventDetail;
}

export interface RuntimeEventRow {
  id: string;
  kind: string;
  severity: RuntimeEventSeverity;
  occurred_at: string;
  agent_group_id: string | null;
  session_id: string | null;
  task_id: string | null;
  causation_id: string | null;
  summary: string;
  detail_json: string;
  created_at: string;
}

export interface RuntimeEventQuery {
  limit?: number;
  sinceOccurredAt?: string;
  beforeOccurredAt?: string;
  beforeId?: string;
  severities?: RuntimeEventSeverity[];
  sessionId?: string;
  agentGroupId?: string;
  taskId?: string;
  kinds?: string[];
  causationId?: string;
}

function clampSummary(summary: string): string {
  if (summary.length <= SUMMARY_HARD_LIMIT) return summary;
  return `${summary.slice(0, SUMMARY_HARD_LIMIT)}[truncated]`;
}

function nowIso(): string {
  return new Date().toISOString();
}

function eventId(): RuntimeEventId {
  return newId('evt');
}

export function recordRuntimeEvent(input: RecordRuntimeEventInput): RuntimeEventId {
  const id = eventId();
  const detail = input.detail;

  if (detail.kind === 'observability.event-write-failed') {
    return recordEventWriteFailureThrottled(id, {
      originalKind: detail.originalKind,
      error: detail.error,
      severity: input.severity,
      summary: input.summary,
      agentGroupId: input.agentGroupId,
      sessionId: input.sessionId,
      taskId: input.taskId,
      causationId: input.causationId,
      occurredAt: input.occurredAt,
    });
  }

  const occurredAt = input.occurredAt ?? nowIso();
  const createdAt = nowIso();
  let detailJson: string;
  try {
    detailJson = JSON.stringify(detail);
  } catch (err) {
    detailJson = JSON.stringify({
      kind: (detail as { kind?: string }).kind ?? 'unknown',
      __serialize_error: err instanceof Error ? err.message : String(err),
    });
  }

  try {
    insertRuntimeEventRow({
      id,
      kind: detail.kind,
      severity: input.severity,
      occurred_at: occurredAt,
      agent_group_id: input.agentGroupId ?? null,
      session_id: input.sessionId ?? null,
      task_id: input.taskId ?? null,
      causation_id: input.causationId ?? null,
      summary: clampSummary(input.summary),
      detail_json: detailJson,
      created_at: createdAt,
    });
    return id;
  } catch (err) {
    console.error('runtime-event write failed', {
      kind: detail.kind,
      err: err instanceof Error ? err.message : String(err),
    });
    tryEmitWriteFailureMeta(detail.kind, err);
    return id;
  }
}

function runtimeEventInsertSql(orIgnore: boolean): string {
  return `INSERT ${orIgnore ? 'OR IGNORE ' : ''}INTO runtime_events (
        id, kind, severity, occurred_at,
        agent_group_id, session_id, task_id, causation_id,
        summary, detail_json, created_at
      ) VALUES (
        @id, @kind, @severity, @occurred_at,
        @agent_group_id, @session_id, @task_id, @causation_id,
        @summary, @detail_json, @created_at
      )`;
}

function insertRuntimeEventRow(row: RuntimeEventRow): void {
  getDb().prepare(runtimeEventInsertSql(false)).run(row);
  noteRuntimeEventsWritten();
}

let writeGeneration = 0;

export function runtimeEventsWriteGeneration(): number {
  return writeGeneration;
}

export function noteRuntimeEventsWritten(): void {
  writeGeneration++;
}

function tryEmitWriteFailureMeta(originalKind: string, err: unknown): void {
  recordEventWriteFailureThrottled(eventId(), {
    originalKind,
    error: err instanceof Error ? err.message : String(err),
    severity: 'warn',
    summary: `event write failed: ${originalKind}`,
  });
}

interface WriteFailureWindow {
  windowStart: string;
  extraCount: number;
  lastOccurredAt: string;
  lastError: string;
  lastSeverity: RuntimeEventSeverity;
  lastAgentGroupId: string | null;
  lastSessionId: string | null;
}

const writeFailureWindows = new Map<string, WriteFailureWindow>();

function hourBucketStart(iso: string): string {
  const d = new Date(iso);
  d.setUTCMinutes(0, 0, 0);
  return d.toISOString();
}

interface EventWriteFailureParams {
  originalKind: string;
  error: string;
  severity: RuntimeEventSeverity;
  summary: string;
  agentGroupId?: string | null;
  sessionId?: string | null;
  taskId?: string | null;
  causationId?: RuntimeEventId | null;
  occurredAt?: string;
}

function writeFailureDetailJson(
  originalKind: string,
  error: string,
  aggregate?: { count: number; windowStart: string; windowEnd: string },
): string {
  return JSON.stringify({
    kind: 'observability.event-write-failed',
    originalKind,
    error,
    ...(aggregate
      ? { aggregated: true, count: aggregate.count, windowStart: aggregate.windowStart, windowEnd: aggregate.windowEnd }
      : {}),
  });
}

function flushWriteFailureWindow(originalKind: string, win: WriteFailureWindow): void {
  if (win.extraCount <= 0) return;
  const totalCount = win.extraCount + 1;
  try {
    insertRuntimeEventRow({
      id: eventId(),
      kind: 'observability.event-write-failed',
      severity: win.lastSeverity,
      occurred_at: win.lastOccurredAt,
      agent_group_id: win.lastAgentGroupId,
      session_id: win.lastSessionId,
      task_id: null,
      causation_id: null,
      summary: `event write failed: ${originalKind} (${totalCount}x in window)`,
      detail_json: writeFailureDetailJson(originalKind, win.lastError, {
        count: totalCount,
        windowStart: win.windowStart,
        windowEnd: win.lastOccurredAt,
      }),
      created_at: nowIso(),
    });
  } catch (err) {
    console.error('runtime-event write-failure aggregate flush failed', { originalKind, err });
  }
}

function recordEventWriteFailureThrottled(id: RuntimeEventId, params: EventWriteFailureParams): RuntimeEventId {
  const occurredAt = params.occurredAt ?? nowIso();
  const bucket = hourBucketStart(occurredAt);
  const agentGroupId = params.agentGroupId ?? null;
  const sessionId = params.sessionId ?? null;
  const existing = writeFailureWindows.get(params.originalKind);

  if (existing && existing.windowStart === bucket) {
    existing.extraCount += 1;
    existing.lastOccurredAt = occurredAt;
    existing.lastError = params.error;
    existing.lastSeverity = params.severity;
    existing.lastAgentGroupId = agentGroupId;
    existing.lastSessionId = sessionId;
    return id;
  }

  if (existing) flushWriteFailureWindow(params.originalKind, existing);

  writeFailureWindows.set(params.originalKind, {
    windowStart: bucket,
    extraCount: 0,
    lastOccurredAt: occurredAt,
    lastError: params.error,
    lastSeverity: params.severity,
    lastAgentGroupId: agentGroupId,
    lastSessionId: sessionId,
  });

  try {
    insertRuntimeEventRow({
      id,
      kind: 'observability.event-write-failed',
      severity: params.severity,
      occurred_at: occurredAt,
      agent_group_id: agentGroupId,
      session_id: sessionId,
      task_id: params.taskId ?? null,
      causation_id: params.causationId ?? null,
      summary: clampSummary(params.summary),
      detail_json: writeFailureDetailJson(params.originalKind, params.error),
      created_at: nowIso(),
    });
  } catch (err) {
    console.error('runtime-event write failed (event-write-failed sample)', { originalKind: params.originalKind, err });
  }
  return id;
}

export function _testOnly_resetEventWriteFailureWindows(): void {
  writeFailureWindows.clear();
}

function normalizeLimit(input: number | undefined): number {
  if (input === undefined) return QUERY_DEFAULT_LIMIT;
  if (!Number.isFinite(input) || input <= 0 || !Number.isInteger(input)) return QUERY_DEFAULT_LIMIT;
  return Math.min(input, QUERY_MAX_LIMIT);
}

type RuntimeEventFilters = Omit<RuntimeEventQuery, 'limit' | 'sinceOccurredAt' | 'beforeOccurredAt' | 'beforeId'>;

function appendRuntimeEventFilters(query: RuntimeEventFilters, where: string[], params: Record<string, unknown>): void {
  if (query.severities && query.severities.length > 0) {
    const placeholders = query.severities.map((_, idx) => `@sev${idx}`).join(', ');
    where.push(`severity IN (${placeholders})`);
    query.severities.forEach((sev, idx) => {
      params[`sev${idx}`] = sev;
    });
  }
  if (query.sessionId) {
    where.push('session_id = @sessionId');
    params.sessionId = query.sessionId;
  }
  if (query.agentGroupId) {
    where.push('agent_group_id = @agentGroupId');
    params.agentGroupId = query.agentGroupId;
  }
  if (query.taskId) {
    where.push('task_id = @taskId');
    params.taskId = query.taskId;
  }
  if (query.kinds && query.kinds.length > 0) {
    const exact: string[] = [];
    const prefixes: string[] = [];
    for (const k of query.kinds) {
      if (k.endsWith('*')) prefixes.push(k.slice(0, -1));
      else exact.push(k);
    }
    const orClauses: string[] = [];
    if (exact.length > 0) {
      const placeholders = exact.map((_, idx) => `@kindExact${idx}`).join(', ');
      orClauses.push(`kind IN (${placeholders})`);
      exact.forEach((k, idx) => {
        params[`kindExact${idx}`] = k;
      });
    }
    for (let i = 0; i < prefixes.length; i++) {
      orClauses.push(`kind LIKE @kindPrefix${i}`);
      params[`kindPrefix${i}`] = `${prefixes[i]}%`;
    }
    if (orClauses.length > 0) where.push(`(${orClauses.join(' OR ')})`);
  }
  if (query.causationId) {
    where.push('causation_id = @causationId');
    params.causationId = query.causationId;
  }
}

export function countRuntimeEvents(query: RuntimeEventFilters & { sinceOccurredAt?: string } = {}): number {
  const where: string[] = [];
  const params: Record<string, unknown> = {};
  if (query.sinceOccurredAt) {
    where.push('occurred_at >= @sinceOccurredAt');
    params.sinceOccurredAt = query.sinceOccurredAt;
  }
  appendRuntimeEventFilters(query, where, params);
  const sql = `SELECT COUNT(*) AS n FROM runtime_events${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''}`;
  return (getDb().prepare(sql).get(params) as { n: number }).n;
}

export function getRuntimeEvents(query: RuntimeEventQuery = {}): RuntimeEventRow[] {
  const where: string[] = [];
  const params: Record<string, unknown> = {};
  let beforeClauseIndex = -1;
  if (query.sinceOccurredAt) {
    where.push('occurred_at >= @sinceOccurredAt');
    params.sinceOccurredAt = query.sinceOccurredAt;
  }
  if (query.beforeOccurredAt && query.beforeId) {
    where.push('(occurred_at < @beforeOccurredAt OR (occurred_at = @beforeOccurredAt AND id < @beforeId))');
    params.beforeOccurredAt = query.beforeOccurredAt;
    params.beforeId = query.beforeId;
  } else if (query.beforeOccurredAt) {
    beforeClauseIndex = where.push('occurred_at <= @beforeOccurredAt') - 1;
    params.beforeOccurredAt = query.beforeOccurredAt;
  }
  appendRuntimeEventFilters(query, where, params);

  const limit = normalizeLimit(query.limit);
  params.limit = limit;
  const orderAndLimit = ' ORDER BY occurred_at DESC, id DESC LIMIT @limit';
  const sql = `SELECT * FROM runtime_events${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''}${orderAndLimit}`;
  const rows = getDb().prepare(sql).all(params) as RuntimeEventRow[];

  const pageStuckInsideTieGroup =
    beforeClauseIndex >= 0 && rows.length === limit && rows[rows.length - 1]!.occurred_at === query.beforeOccurredAt;
  if (pageStuckInsideTieGroup) {
    const strictWhere = [...where];
    strictWhere[beforeClauseIndex] = 'occurred_at < @beforeOccurredAt';
    const strictSql = `SELECT * FROM runtime_events WHERE ${strictWhere.join(' AND ')}${orderAndLimit}`;
    return getDb().prepare(strictSql).all(params) as RuntimeEventRow[];
  }
  return rows;
}

export function getRuntimeEventsForCausation(causationId: string, maxDepth = 10): RuntimeEventRow[] {
  const out: RuntimeEventRow[] = [];
  const seen = new Set<string>();
  let cursor: string | null = causationId;
  for (let depth = 0; depth < maxDepth && cursor !== null; depth++) {
    if (seen.has(cursor)) break;
    seen.add(cursor);
    const row = getDb().prepare('SELECT * FROM runtime_events WHERE id = ?').get(cursor) as RuntimeEventRow | undefined;
    if (!row) break;
    out.push(row);
    cursor = row.causation_id;
  }
  return out;
}

export function hostRuntimeEventsPendingDir(dataDir: string): string {
  return path.join(dataDir, 'runtime-events-pending');
}

export function queueRuntimeEventFile(pendingDir: string, input: RecordRuntimeEventInput): RuntimeEventId {
  const id = eventId();
  const occurredAt = input.occurredAt ?? nowIso();
  const row: RuntimeEventRow = {
    id,
    kind: input.detail.kind,
    severity: input.severity,
    occurred_at: occurredAt,
    agent_group_id: input.agentGroupId ?? null,
    session_id: input.sessionId ?? null,
    task_id: input.taskId ?? null,
    causation_id: input.causationId ?? null,
    summary: clampSummary(input.summary),
    detail_json: JSON.stringify(input.detail),
    created_at: occurredAt,
  };
  fs.mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
  const stem = `${occurredAt.replace(/[^0-9A-Za-z_-]/g, '-')}-${id.replace(/[^0-9A-Za-z_-]/g, '-')}`;
  const tmpPath = path.join(pendingDir, `${stem}.${process.pid}.tmp`);
  fs.writeFileSync(tmpPath, `${JSON.stringify(row)}\n`, { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmpPath, path.join(pendingDir, `${stem}.json`));
  return id;
}

export function harvestHostRuntimeEvents(dataDir: string): void {
  try {
    harvestRuntimeEventsPendingDir(hostRuntimeEventsPendingDir(dataDir));
  } catch (err) {
    console.error('host-level runtime event harvest failed; pending files kept for the next start', {
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

export function pruneRuntimeEvents(cutoff: Date): number {
  const result = getDb().prepare('DELETE FROM runtime_events WHERE occurred_at < ?').run(cutoff.toISOString());
  if (Number(result.changes ?? 0) > 0) noteRuntimeEventsWritten();
  return Number(result.changes ?? 0);
}

export interface HarvestResult {
  harvested: number;
  deleted: number;
  skippedDuplicate: number;
  quarantined: number;
}

function emptyHarvestResult(): HarvestResult {
  return { harvested: 0, deleted: 0, skippedDuplicate: 0, quarantined: 0 };
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isRuntimeEventRow(value: unknown): value is RuntimeEventRow {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<RuntimeEventRow>;
  return (
    typeof row.id === 'string' &&
    typeof row.kind === 'string' &&
    (row.severity === 'info' || row.severity === 'warn' || row.severity === 'error' || row.severity === 'critical') &&
    typeof row.occurred_at === 'string' &&
    isNullableString(row.agent_group_id) &&
    isNullableString(row.session_id) &&
    isNullableString(row.task_id) &&
    isNullableString(row.causation_id) &&
    typeof row.summary === 'string' &&
    typeof row.detail_json === 'string' &&
    typeof row.created_at === 'string'
  );
}

function quarantinePendingFile(filePath: string): boolean {
  const badPath = `${filePath}.bad`;
  try {
    fs.renameSync(filePath, badPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      try {
        fs.renameSync(filePath, `${badPath}.${Date.now()}`);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

function readPendingEventFile(filePath: string): RuntimeEventRow | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
  return isRuntimeEventRow(parsed) ? parsed : null;
}

export function harvestRuntimeEventsPendingDir(pendingDir: string): HarvestResult {
  if (!fs.existsSync(pendingDir)) return emptyHarvestResult();

  const files = fs
    .readdirSync(pendingDir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .slice(0, HARVEST_BATCH_SIZE);

  if (files.length === 0) return emptyHarvestResult();

  const pending: Array<{ row: RuntimeEventRow; filePath: string }> = [];
  let quarantined = 0;
  for (const file of files) {
    const filePath = path.join(pendingDir, file);
    const row = readPendingEventFile(filePath);
    if (!row) {
      if (quarantinePendingFile(filePath)) quarantined++;
      continue;
    }
    pending.push({ row, filePath });
  }

  if (pending.length === 0) {
    return { harvested: 0, deleted: 0, skippedDuplicate: 0, quarantined };
  }

  const central = getDb();
  const insertStmt = central.prepare(runtimeEventInsertSql(true));

  let inserted = 0;
  let skippedDuplicate = 0;
  central.transaction(() => {
    for (const { row } of pending) {
      const result = insertStmt.run({
        ...row,
        created_at: nowIso(),
      });
      if ((result.changes ?? 0) === 0) skippedDuplicate++;
      else inserted++;
    }
  })();
  if (inserted > 0) noteRuntimeEventsWritten();

  let deleted = 0;
  for (const { filePath } of pending) {
    try {
      fs.unlinkSync(filePath);
      deleted++;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  return { harvested: inserted, deleted, skippedDuplicate, quarantined };
}
