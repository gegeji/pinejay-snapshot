import { getDb } from '../../shared/db/connection.js';

export const REVIEW_KINDS = [
  'antipattern',
  'open_loop',
  'repeated_work',
  'contradiction',
  'drift',
  'attention',
  'observation',
  'lookback',
] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];

export const REVIEW_ATTRIBUTIONS = ['infrastructure', 'instruction', 'agent_behavior'] as const;
export type ReviewAttribution = (typeof REVIEW_ATTRIBUTIONS)[number];

export type ReviewStatus = 'reported' | 'useful' | 'wrong' | 'fixed' | 'dismissed' | 'rejected' | 'undelivered';
export type ReviewDecision = 'useful' | 'wrong' | 'fixed' | 'dismissed';

export interface ReviewEvidence {
  readonly threadId?: string;
  readonly index?: number;
  readonly at?: string;
  readonly label?: string;
  readonly quote: string;
}

export interface ReviewItem {
  readonly id: string;
  readonly runId: string;
  readonly sourceMessageId: string;
  readonly patternKey: string;
  readonly kind: ReviewKind;
  readonly attribution: ReviewAttribution | null;
  readonly title: string;
  readonly body: string;
  readonly suggestion: string | null;
  readonly evidence: readonly ReviewEvidence[];
  readonly status: ReviewStatus;
  readonly reason: string | null;
  readonly regression: boolean;
  readonly messageId: string | null;
  readonly createdAt: string;
  readonly decidedAt: string | null;
  readonly decidedBy: string | null;
}

interface Row {
  id: string;
  run_id: string;
  source_message_id: string;
  pattern_key: string;
  kind: ReviewKind;
  attribution: ReviewAttribution | null;
  title: string;
  body: string;
  suggestion: string | null;
  evidence_json: string;
  status: ReviewStatus;
  reason: string | null;
  regression: number;
  message_id: string | null;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

function fromRow(row: Row): ReviewItem {
  return {
    id: row.id,
    runId: row.run_id,
    sourceMessageId: row.source_message_id,
    patternKey: row.pattern_key,
    kind: row.kind,
    attribution: row.attribution,
    title: row.title,
    body: row.body,
    suggestion: row.suggestion,
    evidence: JSON.parse(row.evidence_json) as ReviewEvidence[],
    status: row.status,
    reason: row.reason,
    regression: row.regression === 1,
    messageId: row.message_id,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by,
  };
}

export function insertReviewItem(item: Omit<ReviewItem, 'decidedAt' | 'decidedBy'>): void {
  getDb()
    .prepare(
      `INSERT INTO hermes_review_items
         (id, run_id, source_message_id, pattern_key, kind, attribution, title, body, suggestion, evidence_json,
          status, reason, regression, message_id, created_at)
       VALUES
         (@id, @runId, @sourceMessageId, @patternKey, @kind, @attribution, @title, @body, @suggestion, @evidenceJson,
          @status, @reason, @regression, @messageId, @createdAt)`,
    )
    .run({
      ...item,
      evidenceJson: JSON.stringify(item.evidence),
      regression: item.regression ? 1 : 0,
    });
}

export function getReviewItem(id: string): ReviewItem | null {
  const row = getDb().prepare('SELECT * FROM hermes_review_items WHERE id = ?').get(id) as Row | undefined;
  return row ? fromRow(row) : null;
}

export function hasReviewFromSource(sourceMessageId: string, patternKey: string): boolean {
  return (
    getDb()
      .prepare('SELECT 1 FROM hermes_review_items WHERE source_message_id = ? AND pattern_key = ? LIMIT 1')
      .get(sourceMessageId, patternKey) !== undefined
  );
}

export function latestReviewForPattern(patternKey: string, sinceIso: string): ReviewItem | null {
  const row = getDb()
    .prepare(
      `SELECT * FROM hermes_review_items
        WHERE pattern_key = ? AND created_at >= ? AND status NOT IN ('rejected', 'undelivered')
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
    )
    .get(patternKey, sinceIso) as Row | undefined;
  return row ? fromRow(row) : null;
}

export function countPushedReviews(sinceIso: string): number {
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM hermes_review_items
        WHERE created_at >= ? AND status NOT IN ('rejected', 'undelivered')`,
    )
    .get(sinceIso) as { n: number };
  return row.n;
}

export function listRecentReviewItems(sinceIso: string, limit = 80): ReviewItem[] {
  return (
    getDb()
      .prepare(
        `SELECT * FROM hermes_review_items
          WHERE created_at >= ?
          ORDER BY created_at DESC, id DESC
          LIMIT ?`,
      )
      .all(sinceIso, limit) as Row[]
  ).map(fromRow);
}

export function listReviewItemsForRun(runId: string): ReviewItem[] {
  return (
    getDb().prepare('SELECT * FROM hermes_review_items WHERE run_id = ? ORDER BY created_at, id').all(runId) as Row[]
  ).map(fromRow);
}

export interface RunItemCounts {
  readonly submitted: number;
  readonly pushed: number;
  readonly answered: number;
  readonly rejected: number;
}

export function countReviewItemsByRun(runIds: readonly string[]): Map<string, RunItemCounts> {
  const out = new Map<string, RunItemCounts>();
  if (runIds.length === 0) return out;
  const rows = getDb()
    .prepare(
      `SELECT run_id,
              COUNT(*) AS submitted,
              SUM(CASE WHEN status NOT IN ('rejected', 'undelivered') THEN 1 ELSE 0 END) AS pushed,
              SUM(CASE WHEN status IN ('useful', 'wrong', 'fixed', 'dismissed') THEN 1 ELSE 0 END) AS answered,
              SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected
         FROM hermes_review_items
        WHERE run_id IN (${runIds.map(() => '?').join(',')})
        GROUP BY run_id`,
    )
    .all(...runIds) as Array<{ run_id: string } & RunItemCounts>;
  for (const row of rows) {
    out.set(row.run_id, {
      submitted: row.submitted,
      pushed: row.pushed,
      answered: row.answered,
      rejected: row.rejected,
    });
  }
  return out;
}

export function decideReviewItem(id: string, decision: ReviewDecision, actor: string, now: Date): boolean {
  return (
    getDb()
      .prepare(
        `UPDATE hermes_review_items
            SET status = ?, decided_at = ?, decided_by = ?
          WHERE id = ? AND status NOT IN ('rejected', 'undelivered')`,
      )
      .run(decision, now.toISOString(), actor, id).changes > 0
  );
}
