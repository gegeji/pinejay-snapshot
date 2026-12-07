import { createHash } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { getReadonlyDb } from './connection.js';
import { requirePositiveInteger } from './helpers.js';
import { clarificationRequestsPanel } from './queries.js';
import { ALLOWED_FIELDS } from './updates-deletes.js';
import type { QueryTable } from './types.js';

export interface SuggestedChange {
  table: 'entities';
  id: number;
  field: string;
  before: string | null;
  after: string | null;
  label: string;
}
export interface CheckSuggestion {
  changes: SuggestedChange[];
  explanation: string;
}

function object(raw: unknown): Record<string, unknown> | null {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}
function json(raw: unknown): Record<string, unknown> | null {
  try {
    return typeof raw === 'string' ? object(JSON.parse(raw)) : object(raw);
  } catch {
    return null;
  }
}

export function suggestionOf(context: unknown, row: Record<string, unknown>): CheckSuggestion | null {
  const s = object(json(context)?.suggestion);
  if (!s || !Array.isArray(s.changes) || s.changes.length === 0 || s.changes.length > 20) return null;
  const changes: SuggestedChange[] = [];
  const seen = new Set<string>();
  for (const value of s.changes) {
    const c = object(value);
    if (
      !c ||
      c.table !== 'entities' ||
      !Number.isSafeInteger(c.id) ||
      Number(c.id) <= 0 ||
      typeof c.field !== 'string' ||
      !ALLOWED_FIELDS[c.table].has(c.field) ||
      typeof c.label !== 'string' ||
      !c.label.trim() ||
      !(c.before === null || typeof c.before === 'string') ||
      !(c.after === null || typeof c.after === 'string')
    )
      return null;
    let ids: unknown;
    try {
      ids = JSON.parse(String(row.related_entity_ids ?? '[]'));
    } catch {
      return null;
    }
    if (!Array.isArray(ids) || !ids.map(Number).includes(Number(c.id))) return null;
    const key = `${c.table}:${c.id}:${c.field}`;
    if (seen.has(key)) return null;
    seen.add(key);
    changes.push(c as unknown as SuggestedChange);
  }
  return { changes, explanation: typeof s.explanation === 'string' ? s.explanation : '' };
}

function currentValues(db: Database, suggestion: CheckSuggestion | null): Array<string | null> {
  return (
    suggestion?.changes.map((c) => {
      const r = db.prepare(`SELECT "${c.field}" AS value FROM ${c.table} WHERE id = ?`).get(c.id) as
        { value: unknown } | undefined;
      if (!r) throw new Error(`${c.table}#${c.id} not found`);
      return r.value === null ? null : String(r.value);
    }) ?? []
  );
}

function state(db: Database, id: number) {
  const row = db.prepare('SELECT * FROM clarification_requests WHERE id = ?').get(id) as
    Record<string, unknown> | undefined;
  if (!row) throw new Error(`clarification_request#${id} not found`);
  const suggestion = suggestionOf(row.context, row);
  const current = currentValues(db, suggestion);
  const review = 'user';
  const revision = createHash('sha256')
    .update(JSON.stringify([row, current, review]))
    .digest('hex');
  const answer = json(row.resolution_note);
  return { row, suggestion, current, review, revision, answer };
}

export function issueAnswerState(db: Database, id: number): { revision: string; review: string } | null {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  try {
    const s = state(db, id);
    return { revision: s.revision, review: s.review };
  } catch {
    return null;
  }
}

export interface FindingJudgment {
  role: 'first' | 'review' | 'back';
  model: string | null;
  verdict: string | null;
  reason: string | null;
}
export interface FindingJudgments {
  statement: { id: number; content: string; excerpt: string } | null;
  judgments: FindingJudgment[];
}

export function findingJudgments(db: Database, requestId: number): FindingJudgments | null {
  const sus = db
    .prepare('SELECT statement_ids, proposal, review FROM check_suspects WHERE request_id = ? ORDER BY id DESC LIMIT 1')
    .get(requestId) as { statement_ids: string; proposal: string | null; review: string | null } | undefined;
  if (!sus) return null;
  const first = (JSON.parse(sus.statement_ids) as number[])[0];
  const statement = first
    ? (db.prepare('SELECT id, content, excerpt FROM statements WHERE id = ?').get(first) as
        { id: number; content: string; excerpt: string } | undefined)
    : undefined;
  const judgments: FindingJudgment[] = [];
  const proposal = json(sus.proposal);
  if (proposal)
    judgments.push({
      role: 'first',
      model: 'claude',
      verdict: typeof proposal.verdict === 'string' ? proposal.verdict : null,
      reason: typeof proposal.reason === 'string' ? proposal.reason : null,
    });
  const review = json(sus.review);
  if (review)
    judgments.push({
      role: 'review',
      model: 'codex',
      verdict: review.agree === true ? 'agree' : 'disagree',
      reason: typeof review.reason === 'string' ? review.reason : null,
    });
  return { statement: statement ?? null, judgments };
}

export function checkIssue(id: number): QueryTable {
  const s = state(getReadonlyDb(), requirePositiveInteger('id', id));
  const base = clarificationRequestsPanel({ id, limit: 1 });
  const finding = findingJudgments(getReadonlyDb(), id);
  const extra = {
    suggestion: s.suggestion ? JSON.stringify(s.suggestion) : null,
    current_values: JSON.stringify(s.current),
    revision: s.revision,
    adjudication: s.review,
    answer: s.answer?.kind === 'panel-answer' ? JSON.stringify(s.answer) : null,
    finding: finding ? JSON.stringify(finding) : null,
  };
  return { columns: [...base.columns, ...Object.keys(extra)], rows: base.rows.map((r) => ({ ...r, ...extra })) };
}

export const CHECK_ISSUE_OPS = {};
