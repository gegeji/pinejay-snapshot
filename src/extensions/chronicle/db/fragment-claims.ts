import type { Database } from 'better-sqlite3';

import { getWritableDb } from './connection.js';
import { ChronicleInvalidInputError } from './helpers.js';
import type { QueryTable } from './types.js';

export const FRAGMENT_CLAIM_LEASE_MINUTES = 45;
export const FRAGMENT_CLAIM_LIMIT = 8;
export const DEFAULT_BATCH_GAP_MINUTES = 20;

export const PENDING_FRAGMENT_PREDICATE = `
  statement_status IS NULL
  AND is_self = 1
  AND created_at IS NOT NULL`;

export const FRAGMENT_BATCH_COLUMNS = [
  'fragment_ids',
  'first_created_at',
  'last_created_at',
  'fragment_count',
  'text_preview',
];

export interface ClaimFragmentBatchesInput {
  minutes?: number;
  limit?: number;
  sessionId: string;
  leaseMinutes?: number;
  now?: Date;
}

interface PendingRow {
  id: number;
  raw_text: string | null;
  created_at: string;
  jd: number;
  claimed_by: string | null;
}

export function claimFragmentBatches(input: ClaimFragmentBatchesInput): QueryTable {
  const sessionId = input.sessionId.trim();
  if (!sessionId) throw new ChronicleInvalidInputError('claim-fragment-batches: session required');
  const gapMinutes =
    input.minutes !== undefined && Number.isFinite(input.minutes) && input.minutes > 0
      ? input.minutes
      : DEFAULT_BATCH_GAP_MINUTES;
  const limit =
    Number.isInteger(input.limit) && (input.limit as number) > 0 ? (input.limit as number) : FRAGMENT_CLAIM_LIMIT;
  const now = input.now ?? new Date();
  const leaseMs = (input.leaseMinutes ?? FRAGMENT_CLAIM_LEASE_MINUTES) * 60_000;
  const nowText = now.toISOString();
  const expiresText = new Date(now.getTime() + leaseMs).toISOString();

  const db = getWritableDb();
  const txn = db.transaction((): QueryTable => {
    db.prepare('DELETE FROM fragment_claims WHERE lease_expires_at <= ?').run(nowText);
    const rows = db
      .prepare(
        `SELECT fragments.id AS id, raw_text, created_at, julianday(created_at) AS jd, c.session_id AS claimed_by
           FROM fragments
           LEFT JOIN fragment_claims c ON c.fragment_id = fragments.id
          WHERE ${PENDING_FRAGMENT_PREDICATE}
            AND (c.session_id IS NULL OR c.session_id = $session)
          ORDER BY jd, fragments.id`,
      )
      .all({ session: sessionId }) as PendingRow[];

    const own = rows.filter((r) => r.claimed_by === sessionId);
    const fresh = rows.filter((r) => r.claimed_by === null).slice(0, Math.max(0, limit - own.length));
    const chosen = [...own, ...fresh].sort((a, b) => a.jd - b.jd || a.id - b.id);

    const upsert = db.prepare(
      `INSERT INTO fragment_claims (fragment_id, session_id, claimed_at, lease_expires_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(fragment_id) DO UPDATE SET lease_expires_at = excluded.lease_expires_at
        WHERE session_id = excluded.session_id`,
    );
    for (const r of chosen) upsert.run(r.id, sessionId, nowText, expiresText);

    const batches: PendingRow[][] = [];
    for (const r of chosen) {
      const last = batches[batches.length - 1];
      const prev = last?.[last.length - 1];
      if (last && prev && (r.jd - prev.jd) * 1440 <= gapMinutes) last.push(r);
      else batches.push([r]);
    }
    return {
      columns: FRAGMENT_BATCH_COLUMNS,
      rows: batches.map((b) => ({
        fragment_ids: b.map((r) => r.id).join(','),
        first_created_at: b[0].created_at,
        last_created_at: b[b.length - 1].created_at,
        fragment_count: b.length,
        text_preview: b.map((r) => (r.raw_text ?? '').slice(0, 120)).join(' | '),
      })),
    };
  });
  return txn.immediate();
}

export function assertNoForeignClaim(
  db: Database,
  fragmentIds: readonly number[],
  sessionId: string | null | undefined,
  now: Date = new Date(),
): void {
  if (!sessionId || fragmentIds.length === 0) return;
  const held = db
    .prepare(
      `SELECT fragment_id FROM fragment_claims
        WHERE fragment_id IN (SELECT value FROM json_each(?))
          AND session_id <> ? AND lease_expires_at > ?
        ORDER BY fragment_id`,
    )
    .all(JSON.stringify([...new Set(fragmentIds)]), sessionId, now.toISOString()) as Array<{ fragment_id: number }>;
  if (held.length > 0) {
    throw new ChronicleInvalidInputError(
      `nothing written; fragment ${held.map((h) => h.fragment_id).join(', ')} is held by another compiler session. ` +
        `Leave it to that session; it is handed to you again if the hold runs out.`,
    );
  }
}

export function releaseFragmentClaims(
  db: Database,
  fragmentIds: readonly number[],
  sessionId: string | null | undefined,
): void {
  if (!sessionId || fragmentIds.length === 0) return;
  db.prepare(
    `DELETE FROM fragment_claims
      WHERE session_id = ? AND fragment_id IN (SELECT value FROM json_each(?))`,
  ).run(sessionId, JSON.stringify([...new Set(fragmentIds)]));
}

export function releaseSessionClaims(db: Database, sessionId: string | null | undefined): number {
  if (!sessionId) return 0;
  return db.prepare('DELETE FROM fragment_claims WHERE session_id = ?').run(sessionId).changes;
}

export const FRAGMENT_CLAIM_OPS: Record<string, (argv: string[], actor: string) => { message: string }> = {
  'claim-fragment-batches': (argv) => {
    const table = claimFragmentBatches({
      minutes: argv[0] ? Number(argv[0]) : undefined,
      limit: argv[1] ? Number(argv[1]) : undefined,
      sessionId: argv[2] ?? '',
    });
    return { message: JSON.stringify(table) };
  },
};
