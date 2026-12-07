import { getDb } from './connection.js';
import { newId } from '../contracts/shared/ids.js';

export const REVIEW_SNAPSHOT_MAX_ATTEMPTS = 3;
export const REVIEW_POLICY_REVISION = 'hermes-guards-v1';
const REVIEW_RETRY_BASE_MS = 5 * 60 * 1000;
const REVIEW_RETRY_MAX_MS = 24 * 60 * 60 * 1000;

export type ReviewRetryStatus = 'retrying' | 'blocked' | 'exhausted';
export type ReviewRetryFailureClass = 'invalid_proposal' | 'timeout' | 'provider' | 'rollback' | 'unknown';
export type ReviewRetryWriteFailureClass = Exclude<ReviewRetryFailureClass, 'rollback'>;

const FAILURE_CLASSES = new Set<string>(['invalid_proposal', 'timeout', 'provider', 'rollback', 'unknown']);

function readFailureClass(value: string | null): ReviewRetryFailureClass | null {
  if (value === null) return null;
  return FAILURE_CLASSES.has(value) ? (value as ReviewRetryFailureClass) : 'unknown';
}

type ReviewRetryRow = {
  session_id: string;
  snapshot_seq: number;
  verifier_revision: string;
  status: ReviewRetryStatus;
  attempts: number;
  last_error_class: string;
  last_error: string | null;
  next_retry_at: string | null;
  last_reopened_reason: string | null;
  created_at: string;
  updated_at: string;
};

export interface ReviewSnapshotRetry {
  sessionId: string;
  snapshotSeq: number;
  verifierRevision: string;
  status: ReviewRetryStatus;
  attempts: number;
  lastErrorClass: ReviewRetryFailureClass;
  lastError: string | null;
  nextRetryAt: string | null;
  lastReopenedReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReviewSnapshotRetryTransition {
  id: string;
  sessionId: string;
  snapshotSeq: number;
  fromStatus: ReviewRetryStatus | null;
  toStatus: ReviewRetryStatus | null;
  reason: string;
  attempts: number | null;
  errorClass: ReviewRetryFailureClass | null;
  occurredAt: string;
}

function recordTransition(args: {
  sessionId: string;
  snapshotSeq: number;
  fromStatus: ReviewRetryStatus | null;
  toStatus: ReviewRetryStatus | null;
  reason: string;
  attempts?: number | null;
  errorClass?: ReviewRetryFailureClass | null;
  occurredAt: string;
}): void {
  getDb()
    .prepare(
      `INSERT INTO review_snapshot_retry_transitions
       (id, session_id, snapshot_seq, from_status, to_status, reason, attempts, error_class, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      newId('review-retry-transition'),
      args.sessionId,
      args.snapshotSeq,
      args.fromStatus,
      args.toStatus,
      args.reason,
      args.attempts ?? null,
      args.errorClass ?? null,
      args.occurredAt,
    );
}

function fromRow(row: ReviewRetryRow): ReviewSnapshotRetry {
  return {
    sessionId: row.session_id,
    snapshotSeq: row.snapshot_seq,
    verifierRevision: row.verifier_revision,
    status: row.status,
    attempts: row.attempts,
    lastErrorClass: readFailureClass(row.last_error_class) ?? 'unknown',
    lastError: row.last_error,
    nextRetryAt: row.next_retry_at,
    lastReopenedReason: row.last_reopened_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getReviewSnapshotRetry(sessionId: string, snapshotSeq: number): ReviewSnapshotRetry | null {
  const row = getDb()
    .prepare(
      `SELECT * FROM review_snapshot_retries
       WHERE session_id = ? AND snapshot_seq = ?`,
    )
    .get(sessionId, snapshotSeq) as ReviewRetryRow | undefined;
  return row ? fromRow(row) : null;
}

export function listReviewSnapshotRetries(sessionId: string, snapshotSeq?: number): ReviewSnapshotRetry[] {
  const rows =
    snapshotSeq === undefined
      ? (getDb()
          .prepare(
            `SELECT * FROM review_snapshot_retries
             WHERE session_id = ? ORDER BY snapshot_seq DESC`,
          )
          .all(sessionId) as ReviewRetryRow[])
      : (getDb()
          .prepare(
            `SELECT * FROM review_snapshot_retries
             WHERE session_id = ? AND snapshot_seq = ?`,
          )
          .all(sessionId, snapshotSeq) as ReviewRetryRow[]);
  return rows.map(fromRow);
}

export function listReviewSnapshotRetryTransitions(
  sessionId: string,
  snapshotSeq: number,
): ReviewSnapshotRetryTransition[] {
  return (
    getDb()
      .prepare(
        `SELECT * FROM review_snapshot_retry_transitions
         WHERE session_id = ? AND snapshot_seq = ?
         ORDER BY occurred_at ASC, rowid ASC`,
      )
      .all(sessionId, snapshotSeq) as Array<{
      id: string;
      session_id: string;
      snapshot_seq: number;
      from_status: ReviewRetryStatus | null;
      to_status: ReviewRetryStatus | null;
      reason: string;
      attempts: number | null;
      error_class: string | null;
      occurred_at: string;
    }>
  ).map((row) => ({
    id: row.id,
    sessionId: row.session_id,
    snapshotSeq: row.snapshot_seq,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    reason: row.reason,
    attempts: row.attempts,
    errorClass: readFailureClass(row.error_class),
    occurredAt: row.occurred_at,
  }));
}

export function reviewRetryDelayMs(attempt: number): number {
  const safeAttempt = Math.max(1, attempt);
  return Math.min(REVIEW_RETRY_BASE_MS * 3 ** (safeAttempt - 1), REVIEW_RETRY_MAX_MS);
}

function isDeterministic(classification: ReviewRetryWriteFailureClass): boolean {
  return classification === 'invalid_proposal';
}

export function recordReviewSnapshotFailure(args: {
  sessionId: string;
  snapshotSeq: number;
  failureClass: ReviewRetryWriteFailureClass;
  error?: string | null;
  now?: Date;
  verifierRevision?: string;
  reopenReason?: 'verifier_revision_changed' | 'manual';
}): ReviewSnapshotRetry {
  const db = getDb();
  const write = db.transaction(() => {
    const now = (args.now ?? new Date()).toISOString();
    const revision = args.verifierRevision ?? REVIEW_POLICY_REVISION;
    const existing = db
      .prepare(
        `SELECT * FROM review_snapshot_retries
         WHERE session_id = ? AND snapshot_seq = ?`,
      )
      .get(args.sessionId, args.snapshotSeq) as ReviewRetryRow | undefined;
    const resetForRevision = existing?.verifier_revision !== undefined && existing.verifier_revision !== revision;
    const attempts = resetForRevision ? 1 : (existing?.attempts ?? 0) + 1;
    const status: ReviewRetryStatus = isDeterministic(args.failureClass)
      ? 'blocked'
      : attempts >= REVIEW_SNAPSHOT_MAX_ATTEMPTS
        ? 'exhausted'
        : 'retrying';
    const nextRetryAt =
      status === 'retrying' ? new Date(Date.parse(now) + reviewRetryDelayMs(attempts)).toISOString() : null;
    const reopenReason =
      args.reopenReason ?? (resetForRevision ? 'verifier_revision_changed' : (existing?.last_reopened_reason ?? null));
    db.prepare(
      `INSERT INTO review_snapshot_retries
         (session_id, snapshot_seq, verifier_revision, status, attempts, last_error_class,
          last_error, next_retry_at, last_reopened_reason, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id, snapshot_seq) DO UPDATE SET
         verifier_revision = excluded.verifier_revision,
         status = excluded.status,
         attempts = excluded.attempts,
         last_error_class = excluded.last_error_class,
         last_error = excluded.last_error,
         next_retry_at = excluded.next_retry_at,
         last_reopened_reason = excluded.last_reopened_reason,
         updated_at = excluded.updated_at`,
    ).run(
      args.sessionId,
      args.snapshotSeq,
      revision,
      status,
      attempts,
      args.failureClass,
      args.error ?? null,
      nextRetryAt,
      reopenReason,
      existing?.created_at ?? now,
      now,
    );
    recordTransition({
      sessionId: args.sessionId,
      snapshotSeq: args.snapshotSeq,
      fromStatus: existing?.status ?? null,
      toStatus: status,
      reason: resetForRevision ? 'verifier_revision_changed:failure' : `failure:${args.failureClass}`,
      attempts,
      errorClass: args.failureClass,
      occurredAt: now,
    });
    return getReviewSnapshotRetry(args.sessionId, args.snapshotSeq)!;
  });
  return write.immediate();
}

export function clearReviewSnapshotRetry(sessionId: string, snapshotSeq: number): void {
  getDb()
    .prepare(`DELETE FROM review_snapshot_retries WHERE session_id = ? AND snapshot_seq = ?`)
    .run(sessionId, snapshotSeq);
}
