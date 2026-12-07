import { createHash } from 'node:crypto';

import { recordAuditEvent } from '../../shared/db/audit-events.js';
import { getDb } from '../../shared/db/connection.js';
import type { AuditActorKind } from '../../shared/types.js';
import { newId } from '../../shared/contracts/shared/ids.js';

export const SUGGESTION_CATEGORIES = [
  'fact',
  'preference',
  'procedure',
  'behavior',
  'skill_archive',
  'curation',
] as const;
export type SuggestionCategory = (typeof SUGGESTION_CATEGORIES)[number];

export type SuggestionStatus = 'suggested' | 'active' | 'rejected' | 'expired' | 'retired';

export const SUGGESTION_TTL_DAYS = 14;

export interface SuggestionEvidence {
  readonly sessionId: string;
  readonly messageSeq: number;
  readonly quote: string;
}

export interface SuggestionSkill {
  readonly name: string;
  readonly description: string;
  readonly body: string;
}

export interface ReviewSuggestion {
  readonly id: string;
  readonly agentGroupId: string;
  readonly runId: string | null;
  readonly category: SuggestionCategory;
  readonly body: string;
  readonly skill: SuggestionSkill | null;
  readonly scope: string;
  readonly evidence: readonly SuggestionEvidence[];
  readonly targetId: string | null;
  readonly fingerprint: string;
  readonly status: SuggestionStatus;
  readonly version: number;
  readonly repeatCount: number;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly expiresAt: string;
  readonly digestMessageId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SuggestionActor {
  readonly kind: AuditActorKind;
  readonly id: string;
  readonly display?: string | null;
}

export class SuggestionTransitionError extends Error {}

interface SuggestionRow {
  id: string;
  agent_group_id: string;
  run_id: string | null;
  category: SuggestionCategory;
  body: string;
  skill_json: string | null;
  scope: string;
  evidence_json: string;
  target_id: string | null;
  fingerprint: string;
  status: SuggestionStatus;
  version: number;
  repeat_count: number;
  decided_by: string | null;
  decided_at: string | null;
  expires_at: string;
  digest_message_id: string | null;
  created_at: string;
  updated_at: string;
}

function fromRow(row: SuggestionRow): ReviewSuggestion {
  return {
    id: row.id,
    agentGroupId: row.agent_group_id,
    runId: row.run_id,
    category: row.category,
    body: row.body,
    skill: row.skill_json ? (JSON.parse(row.skill_json) as SuggestionSkill) : null,
    scope: row.scope,
    evidence: JSON.parse(row.evidence_json) as SuggestionEvidence[],
    targetId: row.target_id,
    fingerprint: row.fingerprint,
    status: row.status,
    version: row.version,
    repeatCount: row.repeat_count,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    expiresAt: row.expires_at,
    digestMessageId: row.digest_message_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function normalizeSuggestionBody(body: string): string {
  return body.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

export function suggestionFingerprint(category: SuggestionCategory, body: string): string {
  return createHash('sha256')
    .update(`${category}\n${normalizeSuggestionBody(body)}`)
    .digest('hex');
}

export interface CreateSuggestionInput {
  readonly agentGroupId: string;
  readonly runId: string | null;
  readonly category: SuggestionCategory;
  readonly body: string;
  readonly skill?: SuggestionSkill | null;
  readonly scope?: string;
  readonly evidence?: readonly SuggestionEvidence[];
  readonly targetId?: string | null;
  readonly actor: SuggestionActor;
  readonly now?: Date;
}

export type CreateSuggestionResult =
  | { readonly outcome: 'created'; readonly suggestion: ReviewSuggestion }
  | { readonly outcome: 'duplicate'; readonly suggestion: ReviewSuggestion };

function getRow(id: string): SuggestionRow | undefined {
  return getDb().prepare('SELECT * FROM review_suggestions WHERE id = ?').get(id) as SuggestionRow | undefined;
}

function recordTransition(
  row: SuggestionRow,
  before: SuggestionStatus | null,
  after: SuggestionStatus,
  actor: SuggestionActor,
  timestamp: string,
  extra: Record<string, unknown> = {},
): void {
  recordAuditEvent({
    actorKind: actor.kind,
    actorId: actor.id,
    actorDisplay: actor.display ?? null,
    action: `review_suggestion.${after}`,
    status: 'succeeded',
    targetKind: 'review_suggestion',
    targetId: row.id,
    agentGroupId: row.agent_group_id,
    summary: `${row.category} suggestion ${before ?? 'new'} -> ${after}`,
    metadata: { category: row.category, version: row.version, before, after, ...extra },
    timestamp,
  });
}

export function createSuggestion(input: CreateSuggestionInput): CreateSuggestionResult {
  const db = getDb();
  const now = (input.now ?? new Date()).toISOString();
  const fingerprint = suggestionFingerprint(input.category, input.body);
  return db.transaction((): CreateSuggestionResult => {
    const existing = db
      .prepare(
        `SELECT * FROM review_suggestions
          WHERE agent_group_id = ? AND fingerprint = ?
            AND status IN ('suggested', 'active', 'rejected', 'expired')`,
      )
      .get(input.agentGroupId, fingerprint) as SuggestionRow | undefined;
    if (existing) {
      db.prepare('UPDATE review_suggestions SET repeat_count = repeat_count + 1, updated_at = ? WHERE id = ?').run(
        now,
        existing.id,
      );
      return { outcome: 'duplicate', suggestion: fromRow(getRow(existing.id)!) };
    }
    const id = newId('rsug');
    const expiresAt = new Date(Date.parse(now) + SUGGESTION_TTL_DAYS * 86_400_000).toISOString();
    db.prepare(
      `INSERT INTO review_suggestions
         (id, agent_group_id, run_id, category, body, skill_json, scope, evidence_json, target_id,
          fingerprint, status, version, repeat_count, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'suggested', 1, 0, ?, ?, ?)`,
    ).run(
      id,
      input.agentGroupId,
      input.runId,
      input.category,
      input.body,
      input.skill ? JSON.stringify(input.skill) : null,
      input.scope ?? '',
      JSON.stringify(input.evidence ?? []),
      input.targetId ?? null,
      fingerprint,
      expiresAt,
      now,
      now,
    );
    const row = getRow(id)!;
    recordTransition(row, null, 'suggested', input.actor, now, { runId: input.runId });
    return { outcome: 'created', suggestion: fromRow(row) };
  })();
}

export function getSuggestion(id: string): ReviewSuggestion | null {
  const row = getRow(id);
  return row ? fromRow(row) : null;
}

export function listSuggestions(
  agentGroupId: string,
  filter: { statuses?: readonly SuggestionStatus[]; categories?: readonly SuggestionCategory[] } = {},
): ReviewSuggestion[] {
  const clauses = ['agent_group_id = ?'];
  const params: unknown[] = [agentGroupId];
  if (filter.statuses) {
    if (filter.statuses.length === 0) return [];
    clauses.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`);
    params.push(...filter.statuses);
  }
  if (filter.categories) {
    if (filter.categories.length === 0) return [];
    clauses.push(`category IN (${filter.categories.map(() => '?').join(', ')})`);
    params.push(...filter.categories);
  }
  const rows = getDb()
    .prepare(`SELECT * FROM review_suggestions WHERE ${clauses.join(' AND ')} ORDER BY created_at, id`)
    .all(...params) as SuggestionRow[];
  return rows.map(fromRow);
}

const ALLOWED: Readonly<Record<SuggestionStatus, readonly SuggestionStatus[]>> = {
  suggested: ['active', 'rejected', 'expired'],
  active: ['retired'],
  rejected: [],
  expired: [],
  retired: [],
};

interface TransitionInput {
  readonly id: string;
  readonly to: SuggestionStatus;
  readonly actor: SuggestionActor;
  readonly now: string;
  readonly agentGroupId?: string;
  readonly expectedVersion?: number;
  readonly extra?: Record<string, unknown>;
}

function transition(input: TransitionInput): ReviewSuggestion {
  const row = getRow(input.id);
  if (!row) throw new SuggestionTransitionError(`unknown suggestion ${input.id}`);
  if (input.agentGroupId !== undefined && row.agent_group_id !== input.agentGroupId) {
    throw new SuggestionTransitionError(`suggestion ${input.id} does not belong to group ${input.agentGroupId}`);
  }
  if (!ALLOWED[row.status].includes(input.to)) {
    throw new SuggestionTransitionError(`suggestion ${input.id} cannot move from ${row.status} to ${input.to}`);
  }
  if (input.expectedVersion !== undefined && row.version !== input.expectedVersion) {
    throw new SuggestionTransitionError(
      `suggestion ${input.id} is at version ${row.version}, not ${input.expectedVersion}`,
    );
  }
  const decided = input.to !== 'expired';
  getDb()
    .prepare(
      `UPDATE review_suggestions
          SET status = ?, decided_by = ?, decided_at = ?, updated_at = ?
        WHERE id = ? AND status = ?`,
    )
    .run(
      input.to,
      decided ? input.actor.id : row.decided_by,
      decided ? input.now : row.decided_at,
      input.now,
      row.id,
      row.status,
    );
  recordTransition(row, row.status, input.to, input.actor, input.now, input.extra);
  return fromRow(getRow(row.id)!);
}

export interface DecisionInput {
  readonly id: string;
  readonly actor: SuggestionActor;
  readonly agentGroupId?: string;
  readonly now?: Date;
}

export interface AcceptResult {
  readonly suggestion: ReviewSuggestion;
  readonly retired: readonly ReviewSuggestion[];
}

export function acceptSuggestion(input: DecisionInput & { readonly expectedVersion: number }): AcceptResult {
  const now = (input.now ?? new Date()).toISOString();
  return getDb().transaction((): AcceptResult => {
    const suggestion = transition({
      id: input.id,
      to: 'active',
      actor: input.actor,
      now,
      agentGroupId: input.agentGroupId,
      expectedVersion: input.expectedVersion,
    });
    const retired: ReviewSuggestion[] = [];
    const target = suggestion.targetId ? getRow(suggestion.targetId) : undefined;
    if (target && target.agent_group_id === suggestion.agentGroupId && target.status === 'active') {
      retired.push(
        transition({
          id: target.id,
          to: 'retired',
          actor: input.actor,
          now,
          extra: { supersededBy: suggestion.id },
        }),
      );
    }
    return { suggestion, retired };
  })();
}

export function rejectSuggestion(input: DecisionInput & { readonly expectedVersion: number }): ReviewSuggestion {
  const now = (input.now ?? new Date()).toISOString();
  return getDb().transaction(() =>
    transition({
      id: input.id,
      to: 'rejected',
      actor: input.actor,
      now,
      agentGroupId: input.agentGroupId,
      expectedVersion: input.expectedVersion,
    }),
  )();
}

export function retireSuggestion(input: DecisionInput): ReviewSuggestion {
  const now = (input.now ?? new Date()).toISOString();
  return getDb().transaction(() =>
    transition({ id: input.id, to: 'retired', actor: input.actor, now, agentGroupId: input.agentGroupId }),
  )();
}

const EXPIRY_ACTOR: SuggestionActor = { kind: 'system', id: 'retrospective-expiry' };

export function expireSuggestions(now: Date = new Date()): ReviewSuggestion[] {
  const at = now.toISOString();
  const db = getDb();
  return db.transaction(() => {
    const due = db
      .prepare(`SELECT id FROM review_suggestions WHERE status = 'suggested' AND expires_at <= ? ORDER BY expires_at`)
      .all(at) as { id: string }[];
    return due.map(({ id }) => transition({ id, to: 'expired', actor: EXPIRY_ACTOR, now: at }));
  })();
}
