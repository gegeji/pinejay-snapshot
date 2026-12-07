import { newId } from '../contracts/shared/ids.js';
import { getDb } from './connection.js';

export type ReviewRunSource = 'sweep' | 'manual';
export type ReviewRunStatus = 'dispatched' | 'running' | 'settled' | 'failed' | 'timeout';
export type ReviewChangeState = 'proposed' | 'pending_approval' | 'applied' | 'rejected' | 'rolled_back' | 'conflict';
export type ReviewEffectKind = 'approval' | 'notification' | 'verification' | 'rollback';
export type ReviewEffectWriteKind = Exclude<ReviewEffectKind, 'verification' | 'rollback'>;
export type ReviewEffectStatus = 'pending' | 'running' | 'succeeded' | 'failed';

export class ReviewReportConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReviewReportConflictError';
  }
}

interface ReviewRunRow {
  id: string;
  agent_group_id: string;
  session_id: string;
  source: ReviewRunSource;
  snapshot_seq: number;
  status: ReviewRunStatus;
  verdict: string | null;
  provider: string | null;
  requested_count: number;
  applied_count: number;
  staged_count: number;
  rejected_count: number;
  reason: string | null;
  error: string | null;
  report_message_id: string | null;
  report_dir: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface ReviewChangeRow {
  id: string;
  run_id: string;
  ordinal: number;
  target: string;
  action: string;
  summary: string | null;
  reason: string | null;
  before_hash: string | null;
  after_hash: string | null;
  diff_text: string | null;
  state: ReviewChangeState;
  staging_id: string | null;
  approval_id: string | null;
  created_at: string;
  updated_at: string;
}

interface ReviewEffectRow {
  id: string;
  run_id: string;
  change_id: string | null;
  kind: ReviewEffectKind;
  status: ReviewEffectStatus;
  external_id: string | null;
  payload_json: string | null;
  last_error: string | null;
  attempts: number;
  created_at: string;
  updated_at: string;
}

export interface ReviewRun {
  id: string;
  agentGroupId: string;
  sessionId: string;
  source: ReviewRunSource;
  snapshotSeq: number;
  status: ReviewRunStatus;
  verdict: string | null;
  provider: string | null;
  requestedCount: number;
  appliedCount: number;
  stagedCount: number;
  rejectedCount: number;
  reason: string | null;
  error: string | null;
  reportMessageId: string | null;
  reportDir: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface ReviewChange {
  id: string;
  runId: string;
  ordinal: number;
  target: string;
  action: string;
  summary: string | null;
  reason: string | null;
  beforeHash: string | null;
  afterHash: string | null;
  diffText: string | null;
  state: ReviewChangeState;
  stagingId: string | null;
  approvalId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReviewEffect {
  id: string;
  runId: string;
  changeId: string | null;
  kind: ReviewEffectKind;
  status: ReviewEffectStatus;
  externalId: string | null;
  payloadJson: string | null;
  lastError: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateReviewRunInput {
  id?: string;
  agentGroupId: string;
  sessionId: string;
  source: ReviewRunSource;
  snapshotSeq: number;
  status?: ReviewRunStatus;
  provider?: string | null;
  reason?: string | null;
  createdAt?: string;
}

export interface UpdateReviewRunInput {
  status?: ReviewRunStatus;
  verdict?: string | null;
  provider?: string | null;
  requestedCount?: number;
  appliedCount?: number;
  stagedCount?: number;
  rejectedCount?: number;
  reason?: string | null;
  error?: string | null;
  reportMessageId?: string | null;
  reportDir?: string | null;
  completedAt?: string | null;
  updatedAt?: string;
}

export interface ListReviewRunsInput {
  agentGroupId?: string;
  status?: ReviewRunStatus;
  limit?: number;
}

export interface SettleReviewRunInput {
  runId: string;
  reportMessageId: string;
  status?: Extract<ReviewRunStatus, 'settled' | 'failed' | 'timeout'>;
  verdict?: string | null;
  provider?: string | null;
  requestedCount?: number;
  appliedCount?: number;
  stagedCount?: number;
  rejectedCount?: number;
  reason?: string | null;
  error?: string | null;
  reportDir?: string | null;
  completedAt?: string;
}

export interface ReviewChangeInput {
  id?: string;
  ordinal: number;
  target: string;
  action: string;
  summary?: string | null;
  reason?: string | null;
  beforeHash?: string | null;
  afterHash?: string | null;
  diffText?: string | null;
  state?: ReviewChangeState;
  stagingId?: string | null;
  approvalId?: string | null;
}

export interface UpdateReviewChangeInput {
  ordinal?: number;
  target?: string;
  action?: string;
  summary?: string | null;
  reason?: string | null;
  beforeHash?: string | null;
  afterHash?: string | null;
  diffText?: string | null;
  state?: ReviewChangeState;
  stagingId?: string | null;
  approvalId?: string | null;
  updatedAt?: string;
}

export interface UpsertStagedReviewChangeInput {
  runId: string;
  stagingId: string;
  target: string;
  action: string;
  summary?: string | null;
  reason?: string | null;
  beforeHash?: string | null;
  afterHash?: string | null;
  diffText?: string | null;
  createdAt?: string;
}

export interface UpsertReviewEffectInput {
  id?: string;
  runId: string;
  changeId?: string | null;
  kind: ReviewEffectWriteKind;
  status: ReviewEffectStatus;
  externalId?: string | null;
  payloadJson?: string | null;
  lastError?: string | null;
  attempts?: number;
  createdAt?: string;
}

export interface UpdateReviewEffectInput {
  status?: ReviewEffectStatus;
  externalId?: string | null;
  payloadJson?: string | null;
  lastError?: string | null;
  attempts?: number;
  updatedAt?: string;
}

function runFromRow(row: ReviewRunRow): ReviewRun {
  return {
    id: row.id,
    agentGroupId: row.agent_group_id,
    sessionId: row.session_id,
    source: row.source,
    snapshotSeq: row.snapshot_seq,
    status: row.status,
    verdict: row.verdict,
    provider: row.provider,
    requestedCount: row.requested_count,
    appliedCount: row.applied_count,
    stagedCount: row.staged_count,
    rejectedCount: row.rejected_count,
    reason: row.reason,
    error: row.error,
    reportMessageId: row.report_message_id,
    reportDir: row.report_dir,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function changeFromRow(row: ReviewChangeRow): ReviewChange {
  return {
    id: row.id,
    runId: row.run_id,
    ordinal: row.ordinal,
    target: row.target,
    action: row.action,
    summary: row.summary,
    reason: row.reason,
    beforeHash: row.before_hash,
    afterHash: row.after_hash,
    diffText: row.diff_text,
    state: row.state,
    stagingId: row.staging_id,
    approvalId: row.approval_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function effectFromRow(row: ReviewEffectRow): ReviewEffect {
  return {
    id: row.id,
    runId: row.run_id,
    changeId: row.change_id,
    kind: row.kind,
    status: row.status,
    externalId: row.external_id,
    payloadJson: row.payload_json,
    lastError: row.last_error,
    attempts: row.attempts,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createReviewRun(input: CreateReviewRunInput): ReviewRun {
  const now = input.createdAt ?? new Date().toISOString();
  const id = input.id ?? newId('review-run');
  getDb()
    .prepare(
      `INSERT INTO review_runs
         (id, agent_group_id, session_id, source, snapshot_seq, status,
          provider, reason, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.agentGroupId,
      input.sessionId,
      input.source,
      input.snapshotSeq,
      input.status ?? 'dispatched',
      input.provider ?? null,
      input.reason ?? null,
      now,
      now,
    );
  return getReviewRun(id)!;
}

export function getReviewRun(id: string): ReviewRun | null {
  const row = getDb().prepare('SELECT * FROM review_runs WHERE id = ?').get(id) as ReviewRunRow | undefined;
  return row ? runFromRow(row) : null;
}

export function getReviewRunByReportMessageId(reportMessageId: string): ReviewRun | null {
  const row = getDb().prepare('SELECT * FROM review_runs WHERE report_message_id = ?').get(reportMessageId) as
    ReviewRunRow | undefined;
  return row ? runFromRow(row) : null;
}

export function listReviewRuns(input: ListReviewRunsInput = {}): ReviewRun[] {
  const where: string[] = [];
  const values: unknown[] = [];
  if (input.agentGroupId !== undefined) {
    where.push('agent_group_id = ?');
    values.push(input.agentGroupId);
  }
  if (input.status !== undefined) {
    where.push('status = ?');
    values.push(input.status);
  }
  const limit = Number.isInteger(input.limit) ? Math.min(Math.max(input.limit!, 1), 500) : 100;
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const rows = getDb()
    .prepare(`SELECT * FROM review_runs ${clause} ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(...values, limit) as ReviewRunRow[];
  return rows.map(runFromRow);
}

function addUpdate(sets: string[], values: unknown[], column: string, value: unknown): void {
  if (value === undefined) return;
  sets.push(`${column} = ?`);
  values.push(value);
}

export function updateReviewRun(id: string, input: UpdateReviewRunInput): ReviewRun {
  const sets: string[] = [];
  const values: unknown[] = [];
  addUpdate(sets, values, 'status', input.status);
  addUpdate(sets, values, 'verdict', input.verdict);
  addUpdate(sets, values, 'provider', input.provider);
  addUpdate(sets, values, 'requested_count', input.requestedCount);
  addUpdate(sets, values, 'applied_count', input.appliedCount);
  addUpdate(sets, values, 'staged_count', input.stagedCount);
  addUpdate(sets, values, 'rejected_count', input.rejectedCount);
  addUpdate(sets, values, 'reason', input.reason);
  addUpdate(sets, values, 'error', input.error);
  addUpdate(sets, values, 'report_message_id', input.reportMessageId);
  addUpdate(sets, values, 'report_dir', input.reportDir);
  addUpdate(sets, values, 'completed_at', input.completedAt);
  addUpdate(sets, values, 'updated_at', input.updatedAt ?? new Date().toISOString());

  const result = getDb()
    .prepare(`UPDATE review_runs SET ${sets.join(', ')} WHERE id = ?`)
    .run(...values, id);
  if (result.changes === 0) throw new Error(`review run not found: ${id}`);
  return getReviewRun(id)!;
}

export function settleUnreportedReviewRuns(input: { createdBefore: string; error: string; now?: string }): ReviewRun[] {
  const now = input.now ?? new Date().toISOString();
  const rows = getDb()
    .prepare(
      `UPDATE review_runs
          SET status = 'timeout', verdict = 'failed', error = ?, completed_at = ?, updated_at = ?
        WHERE status IN ('dispatched', 'running')
          AND report_message_id IS NULL
          AND created_at < ?
        RETURNING *`,
    )
    .all(input.error, now, now, input.createdBefore) as ReviewRunRow[];
  return rows.map(runFromRow);
}

export function settleReviewRunByReportMessageId(input: SettleReviewRunInput): {
  run: ReviewRun;
  replayed: boolean;
} {
  const db = getDb();
  const settle = db.transaction(() => {
    const replay = db.prepare('SELECT * FROM review_runs WHERE report_message_id = ?').get(input.reportMessageId) as
      ReviewRunRow | undefined;
    if (replay) {
      if (replay.id !== input.runId) {
        throw new ReviewReportConflictError(
          `review report message ${input.reportMessageId} already belongs to run ${replay.id}`,
        );
      }
      return { run: runFromRow(replay), replayed: true };
    }

    const current = db.prepare('SELECT * FROM review_runs WHERE id = ?').get(input.runId) as ReviewRunRow | undefined;
    if (!current) throw new Error(`review run not found: ${input.runId}`);
    if (current.report_message_id !== null) {
      throw new ReviewReportConflictError(
        `review run ${input.runId} is already settled by report ${current.report_message_id}`,
      );
    }

    const completedAt = input.completedAt ?? new Date().toISOString();
    const run = updateReviewRun(input.runId, {
      status: input.status ?? 'settled',
      verdict: input.verdict ?? null,
      provider: input.provider,
      requestedCount: input.requestedCount,
      appliedCount: input.appliedCount,
      stagedCount: input.stagedCount,
      rejectedCount: input.rejectedCount,
      reason: input.reason,
      error: input.error,
      reportMessageId: input.reportMessageId,
      reportDir: input.reportDir,
      completedAt,
      updatedAt: completedAt,
    });
    return { run, replayed: false };
  });

  return settle.immediate();
}

export function replaceReviewChanges(runId: string, inputs: ReviewChangeInput[]): ReviewChange[] {
  const ordinals = new Set<number>();
  for (const input of inputs) {
    if (!Number.isInteger(input.ordinal) || input.ordinal < 0) {
      throw new Error(`review change ordinal must be a non-negative integer: ${input.ordinal}`);
    }
    if (ordinals.has(input.ordinal)) throw new Error(`duplicate review change ordinal: ${input.ordinal}`);
    ordinals.add(input.ordinal);
  }

  const db = getDb();
  const replace = db.transaction(() => {
    if (!db.prepare('SELECT 1 FROM review_runs WHERE id = ?').get(runId)) {
      throw new Error(`review run not found: ${runId}`);
    }
    const existing = db
      .prepare('SELECT id, ordinal, created_at FROM review_changes WHERE run_id = ?')
      .all(runId) as Array<{ id: string; ordinal: number; created_at: string }>;
    const existingByOrdinal = new Map(existing.map((row) => [row.ordinal, row]));
    db.prepare('DELETE FROM review_changes WHERE run_id = ?').run(runId);

    const insert = db.prepare(
      `INSERT INTO review_changes
         (id, run_id, ordinal, target, action, summary, reason, before_hash,
          after_hash, diff_text, state, staging_id, approval_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const updatedAt = new Date().toISOString();
    for (const input of inputs) {
      const previous = existingByOrdinal.get(input.ordinal);
      insert.run(
        input.id ?? previous?.id ?? newId('review-change'),
        runId,
        input.ordinal,
        input.target,
        input.action,
        input.summary ?? null,
        input.reason ?? null,
        input.beforeHash ?? null,
        input.afterHash ?? null,
        input.diffText ?? null,
        input.state ?? 'proposed',
        input.stagingId ?? null,
        input.approvalId ?? null,
        previous?.created_at ?? updatedAt,
        updatedAt,
      );
    }
    return listReviewChanges(runId);
  });

  return replace.immediate();
}

export function listReviewChanges(runId: string): ReviewChange[] {
  const rows = getDb()
    .prepare('SELECT * FROM review_changes WHERE run_id = ? ORDER BY ordinal ASC')
    .all(runId) as ReviewChangeRow[];
  return rows.map(changeFromRow);
}

export function getReviewChangeByApprovalId(approvalId: string): ReviewChange | null {
  const row = getDb().prepare('SELECT * FROM review_changes WHERE approval_id = ?').get(approvalId) as
    ReviewChangeRow | undefined;
  return row ? changeFromRow(row) : null;
}

export function upsertStagedReviewChange(input: UpsertStagedReviewChangeInput): {
  change: ReviewChange;
  replayed: boolean;
} {
  const db = getDb();
  const upsert = db.transaction(() => {
    const existing = db
      .prepare('SELECT * FROM review_changes WHERE run_id = ? AND staging_id = ?')
      .get(input.runId, input.stagingId) as ReviewChangeRow | undefined;
    if (existing) return { change: changeFromRow(existing), replayed: true };
    if (!db.prepare('SELECT 1 FROM review_runs WHERE id = ?').get(input.runId)) {
      throw new Error(`review run not found: ${input.runId}`);
    }
    const next = db
      .prepare('SELECT COALESCE(MAX(ordinal), -1) + 1 AS ordinal FROM review_changes WHERE run_id = ?')
      .get(input.runId) as { ordinal: number };
    const now = input.createdAt ?? new Date().toISOString();
    const id = newId('review-change');
    db.prepare(
      `INSERT INTO review_changes
         (id, run_id, ordinal, target, action, summary, reason, before_hash,
          after_hash, diff_text, state, staging_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?, ?)`,
    ).run(
      id,
      input.runId,
      next.ordinal,
      input.target,
      input.action,
      input.summary ?? null,
      input.reason ?? null,
      input.beforeHash ?? null,
      input.afterHash ?? null,
      input.diffText ?? null,
      input.stagingId,
      now,
      now,
    );
    return {
      change: changeFromRow(db.prepare('SELECT * FROM review_changes WHERE id = ?').get(id) as ReviewChangeRow),
      replayed: false,
    };
  });
  return upsert.immediate();
}

export function updateReviewChange(id: string, input: UpdateReviewChangeInput): ReviewChange {
  const sets: string[] = [];
  const values: unknown[] = [];
  addUpdate(sets, values, 'ordinal', input.ordinal);
  addUpdate(sets, values, 'target', input.target);
  addUpdate(sets, values, 'action', input.action);
  addUpdate(sets, values, 'summary', input.summary);
  addUpdate(sets, values, 'reason', input.reason);
  addUpdate(sets, values, 'before_hash', input.beforeHash);
  addUpdate(sets, values, 'after_hash', input.afterHash);
  addUpdate(sets, values, 'diff_text', input.diffText);
  addUpdate(sets, values, 'state', input.state);
  addUpdate(sets, values, 'staging_id', input.stagingId);
  addUpdate(sets, values, 'approval_id', input.approvalId);
  addUpdate(sets, values, 'updated_at', input.updatedAt ?? new Date().toISOString());

  const db = getDb();
  const result = db.prepare(`UPDATE review_changes SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  if (result.changes === 0) throw new Error(`review change not found: ${id}`);
  return changeFromRow(db.prepare('SELECT * FROM review_changes WHERE id = ?').get(id) as ReviewChangeRow);
}

export function upsertReviewEffect(input: UpsertReviewEffectInput): ReviewEffect {
  const db = getDb();
  const changeId = input.changeId ?? null;
  const upsert = db.transaction(() => {
    if (!db.prepare('SELECT 1 FROM review_runs WHERE id = ?').get(input.runId)) {
      throw new Error(`review run not found: ${input.runId}`);
    }
    if (changeId !== null) {
      const change = db.prepare('SELECT run_id FROM review_changes WHERE id = ?').get(changeId) as
        { run_id: string } | undefined;
      if (!change) throw new Error(`review change not found: ${changeId}`);
      if (change.run_id !== input.runId) {
        throw new Error(`review change ${changeId} does not belong to run ${input.runId}`);
      }
    }

    const existing = db
      .prepare('SELECT * FROM review_effects WHERE run_id = ? AND kind = ? AND change_id IS ?')
      .get(input.runId, input.kind, changeId) as ReviewEffectRow | undefined;
    if (existing) {
      return updateReviewEffect(existing.id, {
        status: input.status,
        externalId: input.externalId,
        payloadJson: input.payloadJson,
        lastError: input.lastError,
        attempts: input.attempts,
      });
    }

    const now = input.createdAt ?? new Date().toISOString();
    const id = input.id ?? newId('review-effect');
    db.prepare(
      `INSERT INTO review_effects
         (id, run_id, change_id, kind, status, external_id, payload_json,
          last_error, attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.runId,
      changeId,
      input.kind,
      input.status,
      input.externalId ?? null,
      input.payloadJson ?? null,
      input.lastError ?? null,
      input.attempts ?? 0,
      now,
      now,
    );
    return effectFromRow(db.prepare('SELECT * FROM review_effects WHERE id = ?').get(id) as ReviewEffectRow);
  });

  return upsert.immediate();
}

export function updateReviewEffect(id: string, input: UpdateReviewEffectInput): ReviewEffect {
  const sets: string[] = [];
  const values: unknown[] = [];
  addUpdate(sets, values, 'status', input.status);
  addUpdate(sets, values, 'external_id', input.externalId);
  addUpdate(sets, values, 'payload_json', input.payloadJson);
  addUpdate(sets, values, 'last_error', input.lastError);
  addUpdate(sets, values, 'attempts', input.attempts);
  addUpdate(sets, values, 'updated_at', input.updatedAt ?? new Date().toISOString());

  const db = getDb();
  const result = db.prepare(`UPDATE review_effects SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  if (result.changes === 0) throw new Error(`review effect not found: ${id}`);
  return effectFromRow(db.prepare('SELECT * FROM review_effects WHERE id = ?').get(id) as ReviewEffectRow);
}

export function listReviewEffects(runId: string): ReviewEffect[] {
  const rows = getDb()
    .prepare('SELECT * FROM review_effects WHERE run_id = ? ORDER BY created_at ASC, id ASC')
    .all(runId) as ReviewEffectRow[];
  return rows.map(effectFromRow);
}

export function listReviewEffectsByStatus(statuses: readonly ReviewEffectStatus[], limit = 100): ReviewEffect[] {
  const uniqueStatuses = [...new Set(statuses)];
  if (uniqueStatuses.length === 0) return [];
  const safeLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 500) : 100;
  const placeholders = uniqueStatuses.map(() => '?').join(', ');
  const rows = getDb()
    .prepare(
      `SELECT * FROM review_effects
       WHERE status IN (${placeholders})
       ORDER BY created_at ASC, id ASC
       LIMIT ?`,
    )
    .all(...uniqueStatuses, safeLimit) as ReviewEffectRow[];
  return rows.map(effectFromRow);
}
