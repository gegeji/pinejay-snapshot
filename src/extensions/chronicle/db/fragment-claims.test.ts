import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getWritableDb } from './connection.js';
import { applyWriteOp } from './dispatch.js';
import { assertNoForeignClaim, claimFragmentBatches, FRAGMENT_CLAIM_LIMIT } from './fragment-claims.js';
import { queryFragmentBatches } from './queries.js';
import { addStatements, markFragmentNothingToRecord, USER_ENTITY_ID } from './statements.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';
import { addCompilerRun } from './writes-compiler.js';

let testDir: string;

beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('fragment-claims-'));
});

afterEach(() => teardownChronicleTestDb(testDir));

const T0 = new Date('2026-01-10T08:00:00.000Z');
const minutesAfter = (n: number) => new Date(T0.getTime() + n * 60_000);

function fragment(text: string, minute: number): number {
  const at = minutesAfter(minute).toISOString();
  const info = getWritableDb()
    .prepare(`INSERT INTO fragments (raw_text, conversation_date, created_at, is_self) VALUES (?, '2026-01-10', ?, 1)`)
    .run(text, at);
  return Number(info.lastInsertRowid);
}

function idsOf(table: { rows: Array<Record<string, unknown>> }): number[] {
  return table.rows.flatMap((r) => String(r.fragment_ids).split(',').map(Number));
}

function claimRows(): Array<{ fragment_id: number; session_id: string; lease_expires_at: string }> {
  return getWritableDb()
    .prepare('SELECT fragment_id, session_id, lease_expires_at FROM fragment_claims ORDER BY fragment_id')
    .all() as Array<{ fragment_id: number; session_id: string; lease_expires_at: string }>;
}

function statementFor(fragmentId: number, sessionId: string | null) {
  return addStatements(
    [
      {
        fragment_id: fragmentId,
        excerpt: '示例',
        subject_id: USER_ENTITY_ID,
        kind: 'fact',
        content: '用户写了一句示例。',
        holder_id: USER_ENTITY_ID,
      },
    ],
    null,
    '编纂官',
    undefined,
    sessionId,
  );
}

describe('claimFragmentBatches', () => {
  it('hands two sessions disjoint fragments from the same queue', () => {
    const all = Array.from({ length: 10 }, (_, i) => fragment('示例' + i, i));

    const a = claimFragmentBatches({ sessionId: 'sess-a', now: T0 });
    const b = claimFragmentBatches({ sessionId: 'sess-b', now: T0 });

    expect(idsOf(a)).toEqual(all.slice(0, FRAGMENT_CLAIM_LIMIT));
    expect(idsOf(b)).toEqual(all.slice(FRAGMENT_CLAIM_LIMIT));
    expect(claimRows().map((r) => r.session_id)).toEqual([
      ...Array(FRAGMENT_CLAIM_LIMIT).fill('sess-a'),
      ...Array(2).fill('sess-b'),
    ]);
  });

  it('returns what a session already holds, renews its lease and does not grow past the limit', () => {
    const all = Array.from({ length: 10 }, (_, i) => fragment('示例' + i, i));
    claimFragmentBatches({ sessionId: 'sess-a', now: T0 });

    const again = claimFragmentBatches({ sessionId: 'sess-a', now: minutesAfter(10) });

    expect(idsOf(again)).toEqual(all.slice(0, FRAGMENT_CLAIM_LIMIT));
    const leases = new Set(claimRows().map((r) => r.lease_expires_at));
    expect([...leases]).toEqual([minutesAfter(10 + 45).toISOString()]);
  });

  it('hands a crashed session fragments to another session once the lease has expired', () => {
    const all = Array.from({ length: 3 }, (_, i) => fragment('示例' + i, i));
    claimFragmentBatches({ sessionId: 'sess-a', now: T0 });

    expect(idsOf(claimFragmentBatches({ sessionId: 'sess-b', now: minutesAfter(44) }))).toEqual([]);
    const late = claimFragmentBatches({ sessionId: 'sess-b', now: minutesAfter(45) });

    expect(idsOf(late)).toEqual(all);
    expect(new Set(claimRows().map((r) => r.session_id))).toEqual(new Set(['sess-b']));
  });

  it('groups claimed fragments into batches by the same gap rule as the plain read', () => {
    fragment('示例一', 0);
    fragment('示例二', 5);
    fragment('示例三', 120);

    const claimed = claimFragmentBatches({ sessionId: 'sess-a', minutes: 20, now: T0 });

    expect(claimed.columns).toEqual(queryFragmentBatches({ minutes: 20 }).columns);
    expect(claimed.rows.map((r) => [r.fragment_ids, r.fragment_count])).toEqual(
      queryFragmentBatches({ minutes: 20 }).rows.map((r) => [r.fragment_ids, r.fragment_count]),
    );
  });

  it('leaves written fragments out and needs a session', () => {
    const f = fragment('示例', 0);
    markFragmentNothingToRecord(f, '只是应答', '编纂官');
    expect(idsOf(claimFragmentBatches({ sessionId: 'sess-a', now: T0 }))).toEqual([]);
    expect(() => claimFragmentBatches({ sessionId: ' ', now: T0 })).toThrow(/session required/);
  });

  it('is a host-only op that takes its session from the last slot', () => {
    const f = fragment('示例', 0);
    const result = applyWriteOp({
      op: 'claim-fragment-batches',
      argv: ['8', '', 'sess-host'],
      actor: 'host-fragment-claim',
    });
    if (!result.ok) throw new Error(result.error);
    expect(JSON.parse(result.stdout).rows[0].fragment_ids).toBe(String(f));
    expect(claimRows()).toMatchObject([{ fragment_id: f, session_id: 'sess-host' }]);
  });
});

describe('writes against a claim', () => {
  it('refuses a statement write from a session that does not hold the fragment, and writes nothing', () => {
    const f = fragment('示例', 0);
    claimFragmentBatches({ sessionId: 'sess-a', now: new Date() });

    expect(() => statementFor(f, 'sess-b')).toThrow(/held by another compiler session/);
    expect(() => markFragmentNothingToRecord(f, '只是应答', '编纂官', 'sess-b')).toThrow(/held by another/);
    const db = getWritableDb();
    expect((db.prepare('SELECT COUNT(*) AS n FROM statements').get() as { n: number }).n).toBe(0);
    expect(claimRows()).toMatchObject([{ fragment_id: f, session_id: 'sess-a' }]);
  });

  it('lets the holder write, and the claim ends with the write', () => {
    const [f, g] = [fragment('示例', 0), fragment('示例', 1)];
    claimFragmentBatches({ sessionId: 'sess-a', now: new Date() });

    statementFor(f, 'sess-a');
    expect(claimRows().map((r) => r.fragment_id)).toEqual([g]);
    markFragmentNothingToRecord(g, '只是应答', '编纂官', 'sess-a');
    expect(claimRows()).toEqual([]);
  });

  it('does not hold writes without a session, or on fragments nobody claimed', () => {
    const [f, g] = [fragment('示例', 0), fragment('示例', 1)];
    claimFragmentBatches({ sessionId: 'sess-a', limit: 1, now: new Date() });

    statementFor(f, null);
    statementFor(g, 'sess-b');
    expect(claimRows()).toMatchObject([{ fragment_id: f, session_id: 'sess-a' }]);
  });

  it('ignores a claim whose lease has run out', () => {
    const f = fragment('示例', 0);
    claimFragmentBatches({ sessionId: 'sess-a', now: new Date(Date.now() - 46 * 60_000) });

    expect(() => assertNoForeignClaim(getWritableDb(), [f], 'sess-b')).not.toThrow();
    statementFor(f, 'sess-b');
  });

  it('frees every fragment a session still holds when its run is recorded', () => {
    const [f, g] = [fragment('示例', 0), fragment('示例', 1)];
    claimFragmentBatches({ sessionId: 'sess-a', limit: 1, now: new Date() });
    claimFragmentBatches({ sessionId: 'sess-b', limit: 1, now: new Date() });
    statementFor(f, 'sess-a');
    expect(claimRows()).toMatchObject([{ fragment_id: g, session_id: 'sess-b' }]);
    claimFragmentBatches({ sessionId: 'sess-a', limit: 1, now: new Date() });
    expect(claimRows()).toHaveLength(1);

    addCompilerRun({ outcome: 'clean', sessionId: 'sess-a' }, '编纂官');

    addCompilerRun({ outcome: 'clean', sessionId: 'sess-b' }, '编纂官');
    expect(claimRows()).toEqual([]);
    expect(idsOf(claimFragmentBatches({ sessionId: 'sess-c', now: new Date() }))).toEqual([g]);
  });
});
