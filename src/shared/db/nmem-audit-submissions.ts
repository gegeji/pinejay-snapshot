import { createHash } from 'node:crypto';

import { getDb } from './connection.js';
import { newId } from '../contracts/shared/ids.js';

export type NmemAuditSubmissionStatus = 'processing' | 'accepted' | 'rejected' | 'platform_failed';

export interface NmemAuditSubmissionTurnContext {
  schemaVersion?: number;
  classification?: string;
  sessionId?: string;
  incarnationId?: string;
  turnId?: string;
  taskId?: string;
  taskIds?: string[];
  seriesId?: string;
  inReplyTo?: string;
  contributorIds?: string[];
  startedAt?: string;
  updatedAt?: string;
}

interface NmemAuditSubmissionRow {
  id: string;
  message_out_id: string;
  source_session_id: string;
  source_agent_group_id: string;
  source_task_id: string | null;
  source_series_id: string | null;
  source_incarnation_id: string | null;
  turn_id: string | null;
  turn_classification: string;
  task_ids_json: string;
  contributor_ids_json: string;
  turn_context_json: string;
  status: NmemAuditSubmissionStatus;
  stage: string;
  error_code: string | null;
  validation_errors_json: string;
  container_validation_errors_json: string;
  report_json: string;
  report_hash: string;
  accepted_report_id: string | null;
  model: string | null;
  submitted_at: string | null;
  received_at: string;
  processed_at: string | null;
  created_at: string;
}

export interface NmemAuditSubmissionView {
  id: string;
  messageOutId: string;
  sourceSessionId: string;
  sourceAgentGroupId: string;
  sourceTaskId: string | null;
  sourceSeriesId: string | null;
  sourceIncarnationId: string | null;
  turnId: string | null;
  turnClassification: string;
  taskIds: string[];
  contributorIds: string[];
  turnContext: NmemAuditSubmissionTurnContext;
  status: NmemAuditSubmissionStatus;
  stage: string;
  errorCode: string | null;
  validationErrors: string[];
  containerValidationErrors: string[];
  report: unknown;
  reportHash: string;
  acceptedReportId: string | null;
  model: string | null;
  submittedAt: string | null;
  receivedAt: string;
  processedAt: string | null;
}

function json(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function rowToView(row: NmemAuditSubmissionRow): NmemAuditSubmissionView {
  return {
    id: row.id,
    messageOutId: row.message_out_id,
    sourceSessionId: row.source_session_id,
    sourceAgentGroupId: row.source_agent_group_id,
    sourceTaskId: row.source_task_id,
    sourceSeriesId: row.source_series_id,
    sourceIncarnationId: row.source_incarnation_id,
    turnId: row.turn_id,
    turnClassification: row.turn_classification,
    taskIds: stringList(JSON.parse(row.task_ids_json)),
    contributorIds: stringList(JSON.parse(row.contributor_ids_json)),
    turnContext: JSON.parse(row.turn_context_json) as NmemAuditSubmissionTurnContext,
    status: row.status,
    stage: row.stage,
    errorCode: row.error_code,
    validationErrors: stringList(JSON.parse(row.validation_errors_json)),
    containerValidationErrors: stringList(JSON.parse(row.container_validation_errors_json)),
    report: JSON.parse(row.report_json) as unknown,
    reportHash: row.report_hash,
    acceptedReportId: row.accepted_report_id,
    model: row.model,
    submittedAt: row.submitted_at,
    receivedAt: row.received_at,
    processedAt: row.processed_at,
  };
}

export function beginNmemAuditSubmission(input: {
  messageOutId: string;
  sourceSessionId: string;
  sourceAgentGroupId: string;
  sourceTaskId?: string | null;
  sourceSeriesId?: string | null;
  turnContext?: NmemAuditSubmissionTurnContext | null;
  containerValidationErrors?: string[];
  report: unknown;
  model?: string | null;
  submittedAt?: string | null;
}): { submission: NmemAuditSubmissionView; replayed: boolean } {
  const existing = getDb()
    .prepare('SELECT * FROM nmem_audit_submissions WHERE message_out_id = ?')
    .get(input.messageOutId) as NmemAuditSubmissionRow | undefined;
  if (existing) return { submission: rowToView(existing), replayed: true };

  const now = new Date().toISOString();
  const turn = input.turnContext ?? {};
  const reportJson = json(input.report);
  const row: NmemAuditSubmissionRow = {
    id: newId('nmem-submission'),
    message_out_id: input.messageOutId,
    source_session_id: input.sourceSessionId,
    source_agent_group_id: input.sourceAgentGroupId,
    source_task_id: input.sourceTaskId !== undefined ? input.sourceTaskId : (turn.taskId ?? null),
    source_series_id: input.sourceSeriesId !== undefined ? input.sourceSeriesId : (turn.seriesId ?? null),
    source_incarnation_id: turn.incarnationId ?? null,
    turn_id: turn.turnId ?? null,
    turn_classification: turn.classification ?? 'unknown',
    task_ids_json: json(turn.taskIds ?? (turn.taskId ? [turn.taskId] : [])),
    contributor_ids_json: json(turn.contributorIds ?? []),
    turn_context_json: json(turn),
    status: 'processing',
    stage: 'received',
    error_code: null,
    validation_errors_json: '[]',
    container_validation_errors_json: json(input.containerValidationErrors ?? []),
    report_json: reportJson,
    report_hash: createHash('sha256').update(reportJson).digest('hex'),
    accepted_report_id: null,
    model: input.model ?? null,
    submitted_at: input.submittedAt ?? null,
    received_at: now,
    processed_at: null,
    created_at: now,
  };
  getDb()
    .prepare(
      `INSERT INTO nmem_audit_submissions (
         id, message_out_id, source_session_id, source_agent_group_id,
         source_task_id, source_series_id, source_incarnation_id, turn_id,
         turn_classification, task_ids_json, contributor_ids_json, turn_context_json,
         status, stage, error_code, validation_errors_json,
         container_validation_errors_json, report_json, report_hash,
         accepted_report_id, model, submitted_at, received_at, processed_at, created_at
       ) VALUES (
         @id, @message_out_id, @source_session_id, @source_agent_group_id,
         @source_task_id, @source_series_id, @source_incarnation_id, @turn_id,
         @turn_classification, @task_ids_json, @contributor_ids_json, @turn_context_json,
         @status, @stage, @error_code, @validation_errors_json,
         @container_validation_errors_json, @report_json, @report_hash,
         @accepted_report_id, @model, @submitted_at, @received_at, @processed_at, @created_at
       )`,
    )
    .run(row);
  return { submission: rowToView(row), replayed: false };
}

export function finishNmemAuditSubmission(
  messageOutId: string,
  result: {
    status: Exclude<NmemAuditSubmissionStatus, 'processing'>;
    stage: string;
    errorCode?: string | null;
    validationErrors?: string[];
    acceptedReportId?: string | null;
    sourceTaskId?: string | null;
    sourceSeriesId?: string | null;
  },
): NmemAuditSubmissionView {
  const processedAt = new Date().toISOString();
  getDb()
    .prepare(
      `UPDATE nmem_audit_submissions
       SET status = @status,
           stage = @stage,
           error_code = @error_code,
           validation_errors_json = @validation_errors_json,
           accepted_report_id = @accepted_report_id,
           source_task_id = COALESCE(@source_task_id, source_task_id),
           source_series_id = COALESCE(@source_series_id, source_series_id),
           processed_at = @processed_at
       WHERE message_out_id = @message_out_id`,
    )
    .run({
      message_out_id: messageOutId,
      status: result.status,
      stage: result.stage,
      error_code: result.errorCode ?? null,
      validation_errors_json: json(result.validationErrors ?? []),
      accepted_report_id: result.acceptedReportId ?? null,
      source_task_id: result.sourceTaskId ?? null,
      source_series_id: result.sourceSeriesId ?? null,
      processed_at: processedAt,
    });
  const row = getDb().prepare('SELECT * FROM nmem_audit_submissions WHERE message_out_id = ?').get(messageOutId) as
    NmemAuditSubmissionRow | undefined;
  if (!row) throw new Error(`nMem audit submission ${messageOutId} disappeared while finalizing`);
  return rowToView(row);
}

export function getNmemAuditSubmissionByMessageId(messageOutId: string): NmemAuditSubmissionView | null {
  const row = getDb().prepare('SELECT * FROM nmem_audit_submissions WHERE message_out_id = ?').get(messageOutId) as
    NmemAuditSubmissionRow | undefined;
  return row ? rowToView(row) : null;
}

export function getLatestNmemAuditSubmissionByTaskId(taskId: string): NmemAuditSubmissionView | null {
  const row = getDb()
    .prepare(
      'SELECT * FROM nmem_audit_submissions WHERE source_task_id = ? ORDER BY received_at DESC, created_at DESC, id DESC LIMIT 1',
    )
    .get(taskId) as NmemAuditSubmissionRow | undefined;
  return row ? rowToView(row) : null;
}

export function listNmemAuditSubmissionsByTaskId(taskId: string, limit = 200): NmemAuditSubmissionView[] {
  const safeLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 500) : 200;
  return (
    getDb()
      .prepare(
        `SELECT * FROM nmem_audit_submissions
         WHERE source_task_id = ?
         ORDER BY received_at DESC, created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(taskId, safeLimit) as NmemAuditSubmissionRow[]
  ).map(rowToView);
}

export function getLatestNmemAuditSubmissionsByTaskIds(taskIds: string[]): Map<string, NmemAuditSubmissionView> {
  if (taskIds.length === 0) return new Map();
  const placeholders = taskIds.map(() => '?').join(',');
  const rows = getDb()
    .prepare(
      `SELECT * FROM nmem_audit_submissions
       WHERE source_task_id IN (${placeholders})
       ORDER BY received_at DESC, created_at DESC, id DESC`,
    )
    .all(...taskIds) as NmemAuditSubmissionRow[];
  const latest = new Map<string, NmemAuditSubmissionView>();
  for (const row of rows) {
    if (row.source_task_id && !latest.has(row.source_task_id)) latest.set(row.source_task_id, rowToView(row));
  }
  return latest;
}

export interface NmemAuditSubmissionSummary {
  latest: NmemAuditSubmissionView;
  count: number;
}

export function getNmemAuditSubmissionSummariesByTaskIds(taskIds: string[]): Map<string, NmemAuditSubmissionSummary> {
  if (taskIds.length === 0) return new Map();
  const placeholders = taskIds.map(() => '?').join(',');
  const counts = getDb()
    .prepare(
      `SELECT source_task_id, COUNT(*) AS attempts FROM nmem_audit_submissions
       WHERE source_task_id IN (${placeholders})
       GROUP BY source_task_id`,
    )
    .all(...taskIds) as Array<{ source_task_id: string; attempts: number }>;
  const attempts = new Map(counts.map((row) => [row.source_task_id, row.attempts]));
  const summaries = new Map<string, NmemAuditSubmissionSummary>();
  for (const [taskId, latest] of getLatestNmemAuditSubmissionsByTaskIds(taskIds)) {
    summaries.set(taskId, { latest, count: attempts.get(taskId) ?? 1 });
  }
  return summaries;
}

export function listNmemAuditSubmissions(
  limit = 200,
  since: string | null = null,
  until: string | null = null,
): NmemAuditSubmissionView[] {
  const safeLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 500) : 200;
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (since) {
    clauses.push('received_at >= ?');
    params.push(since);
  }
  if (until) {
    clauses.push('received_at <= ?');
    params.push(until);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(safeLimit);
  return (
    getDb()
      .prepare(
        `SELECT * FROM nmem_audit_submissions ${where} ORDER BY received_at DESC, created_at DESC, id DESC LIMIT ?`,
      )
      .all(...params) as NmemAuditSubmissionRow[]
  ).map(rowToView);
}
