import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getWritableDb } from './connection.js';
import { applyMigrations } from './schema.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';

let testDir: string;

beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('clarification-fold-'));
});

afterEach(() => teardownChronicleTestDb(testDir));

interface Seed {
  id: number;
  type?: string;
  question: string;
  fragments: string;
  entities?: string;
  status?: 'open' | 'asked' | 'resolved' | 'dismissed' | 'user_unknown';
  askedCount?: number;
  lastAskedAt?: string | null;
  nextAskAfter?: string | null;
  by?: string | null;
  context?: string | null;
  note?: string | null;
}

function seed(rows: Seed[]): void {
  const insert = getWritableDb().prepare(
    `INSERT INTO clarification_requests
       (id, request_type, risk_level, question, source_fragment_ids, related_entity_ids,
        status, created_at, asked_count, last_asked_at, next_ask_after, proposer_session_id, context, resolution_note)
     VALUES (?, ?, 'high', ?, ?, ?, ?, '2026-11-09T08:04:44Z', ?, ?, ?, ?, ?, ?)`,
  );
  for (const r of rows) {
    insert.run(
      r.id,
      r.type ?? 'person_name',
      r.question,
      r.fragments,
      r.entities ?? '[]',
      r.status ?? 'open',
      r.askedCount ?? 0,
      r.lastAskedAt ?? null,
      r.nextAskAfter ?? null,
      r.by === undefined ? `sess-${r.id}` : r.by,
      r.context ?? null,
      r.note ?? null,
    );
  }
}

function state(): Array<{ id: number; status: string; note: string | null }> {
  return getWritableDb()
    .prepare('SELECT id, status, resolution_note AS note FROM clarification_requests ORDER BY id')
    .all() as Array<{ id: number; status: string; note: string | null }>;
}

const PRODUCTION_SHAPED: Seed[] = [
  {
    id: 1483,
    question: '读书会上“他们”是谁？',
    fragments: '[3976,3977]',
    status: 'asked',
    askedCount: 1,
    lastAskedAt: '2026-11-09T08:05:00Z',
    nextAskAfter: '2026-11-16T08:05:00Z',
  },
  {
    id: 1484,
    question: '请问“他们”指哪几位？',
    fragments: '[3976,3977]',
    status: 'asked',
    askedCount: 1,
    lastAskedAt: '2026-11-09T08:05:10Z',
    nextAskAfter: '2026-11-16T08:05:10Z',
  },
  { id: 1455, question: '示例乙是谁？', fragments: '[2277]', status: 'open' },
  { id: 1456, question: '示例乙指哪位？', fragments: '[2277]', status: 'open' },
  { id: 1480, question: '“他们”是谁？', fragments: '[3973,3974]', status: 'open' },
  { id: 1481, question: '示例丙是谁？', fragments: '[3973,3974]', entities: '[789]', status: 'open' },
  { id: 1474, question: '示例丁是谁？', fragments: '[3965]', status: 'resolved' },
  { id: 1475, question: '示例丁指哪位？', fragments: '[3965]', status: 'resolved' },
  {
    id: 1385,
    type: 'person_merge',
    question: '甲和乙？',
    fragments: '[3517]',
    entities: '[2896,248]',
    status: 'asked',
    askedCount: 1,
  },
  {
    id: 1386,
    type: 'person_merge',
    question: '丙和丁？',
    fragments: '[3517]',
    entities: '[13]',
    status: 'asked',
    askedCount: 1,
  },
  {
    id: 1387,
    type: 'person_merge',
    question: '戊和己？',
    fragments: '[3517]',
    entities: '[2921,283]',
    status: 'asked',
    askedCount: 1,
  },
  {
    id: 1067,
    type: 'relation_conflict',
    question: '关系一',
    fragments: '[]',
    entities: '[1478,1479,1485,1486]',
    status: 'asked',
  },
  {
    id: 1369,
    type: 'relation_conflict',
    question: '关系二',
    fragments: '[]',
    entities: '[1478,1479]',
    status: 'asked',
  },
  { id: 1490, question: '甲？', fragments: '[4001]', status: 'open' },
  { id: 1491, question: '乙？', fragments: '[4001,4002]', status: 'open' },
];

describe('migrateClarificationSameFragments', () => {
  it('keeps the earliest, closes the rest with a note naming it, and reports what it changed', () => {
    seed(PRODUCTION_SHAPED);

    const { applied } = applyMigrations(getWritableDb());

    expect(state()).toEqual([
      { id: 1067, status: 'asked', note: null },
      { id: 1369, status: 'asked', note: null },
      { id: 1385, status: 'asked', note: null },
      { id: 1386, status: 'asked', note: null },
      { id: 1387, status: 'asked', note: null },
      { id: 1455, status: 'open', note: null },
      { id: 1456, status: 'dismissed', note: expect.stringContaining('kept request #1455') },
      { id: 1474, status: 'resolved', note: null },
      { id: 1475, status: 'resolved', note: null },
      { id: 1480, status: 'open', note: null },
      { id: 1481, status: 'dismissed', note: expect.stringContaining('kept request #1480') },
      { id: 1483, status: 'asked', note: null },
      { id: 1484, status: 'dismissed', note: expect.stringContaining('kept request #1483') },
      { id: 1490, status: 'open', note: null },
      { id: 1491, status: 'open', note: null },
    ]);
    expect(applied).toContain('clarification same-fragment dedup (3 closed: #1456->#1455, #1481->#1480, #1484->#1483)');
  });

  it('leaves alone a later request a Host rule filed, even on the same fragments', () => {
    seed([
      { id: 20, question: '问一', fragments: '[60]' },
      { id: 21, question: '规则的问法', fragments: '[60]', by: null },
    ]);

    const { applied } = applyMigrations(getWritableDb());

    expect(state().map((r) => r.status)).toEqual(['open', 'open']);
    expect(applied.filter((a) => a.includes('same-fragment'))).toEqual([]);
  });

  it('audits every closed request with its old and new row, as the other migrations do', () => {
    seed(PRODUCTION_SHAPED);
    applyMigrations(getWritableDb());

    const audits = getWritableDb()
      .prepare(
        `SELECT row_id, actor, action, reason, old_values, new_values FROM audit_log
          WHERE reason LIKE 'deduplicate-clarification-same-fragments%' ORDER BY row_id`,
      )
      .all() as Array<{
      row_id: string;
      actor: string;
      action: string;
      reason: string;
      old_values: string;
      new_values: string;
    }>;

    expect(audits.map((a) => a.row_id)).toEqual(['1456', '1481', '1484']);
    for (const a of audits) {
      expect(a).toMatchObject({
        actor: 'chronicle-db-migrate',
        action: 'UPDATE',
        reason: 'deduplicate-clarification-same-fragments',
      });
      expect(JSON.parse(a.old_values).status).toMatch(/open|asked/);
      expect(JSON.parse(a.new_values).status).toBe('dismissed');
    }
  });

  it('lets a kept request that was never asked inherit the asked state of a closed one', () => {
    seed([
      { id: 10, question: '问一', fragments: '[50]', status: 'open' },
      {
        id: 11,
        question: '问二',
        fragments: '[50]',
        status: 'asked',
        askedCount: 2,
        lastAskedAt: '2026-11-09T09:00:00Z',
        nextAskAfter: '2026-11-16T09:00:00Z',
      },
    ]);

    applyMigrations(getWritableDb());

    const kept = getWritableDb()
      .prepare('SELECT status, asked_count, last_asked_at, next_ask_after FROM clarification_requests WHERE id = 10')
      .get();
    expect(kept).toEqual({
      status: 'asked',
      asked_count: 2,
      last_asked_at: '2026-11-09T09:00:00Z',
      next_ask_after: '2026-11-16T09:00:00Z',
    });
    expect(state().find((r) => r.id === 11)?.status).toBe('dismissed');
    const keptAudit = getWritableDb()
      .prepare(
        `SELECT reason FROM audit_log WHERE table_name = 'clarification_requests' AND row_id = '10' AND reason LIKE '%inherits%'`,
      )
      .all();
    expect(keptAudit).toHaveLength(1);
  });

  const pending = (n: number) => ({ fragment_id: n, excerpt: '示例', kind: 'happened', content: '待填 ' + n });
  const contextOf = (id: number) =>
    JSON.parse(
      (
        getWritableDb().prepare('SELECT context FROM clarification_requests WHERE id = ?').get(id) as {
          context: string;
        }
      ).context,
    );
  const answer = JSON.stringify({
    kind: 'panel-answer',
    text: '示例回答',
    status: 'pending',
    operationId: 'op-1',
    sessionId: 'sess-adj',
  });

  it('moves pending statements of a closed request to the kept one without repeats', () => {
    seed([
      {
        id: 30,
        question: '问一',
        fragments: '[70]',
        context: JSON.stringify({ evidence: '甲', pending_statements: [pending(70)] }),
      },
      {
        id: 31,
        question: '问二',
        fragments: '[70]',
        context: JSON.stringify({ evidence: '乙', pending_statements: [pending(70), pending(71)] }),
      },
    ]);

    applyMigrations(getWritableDb());

    expect(state().map((r) => r.status)).toEqual(['open', 'dismissed']);
    expect(contextOf(30)).toEqual({ evidence: '甲', pending_statements: [pending(70), pending(71)] });
  });

  it('keeps a request apart when its context cannot be merged', () => {
    seed([
      { id: 32, question: '问一', fragments: '[72]', context: JSON.stringify({ pending_statements: [pending(72)] }) },
      { id: 33, question: '问二', fragments: '[72]', context: 'not json' },
    ]);
    const { applied } = applyMigrations(getWritableDb());
    expect(state().map((r) => r.status)).toEqual(['open', 'open']);
    expect(applied.filter((a) => a.includes('same-fragment'))).toEqual([]);
  });

  it('never closes a request holding a panel answer: it becomes the survivor of its group', () => {
    seed([
      { id: 40, question: '问一', fragments: '[80]', context: JSON.stringify({ pending_statements: [pending(80)] }) },
      {
        id: 41,
        question: '问二',
        fragments: '[80]',
        context: JSON.stringify({ pending_statements: [pending(81)] }),
        note: answer,
      },
      { id: 42, question: '问三', fragments: '[80]' },
    ]);

    applyMigrations(getWritableDb());

    expect(state()).toEqual([
      { id: 40, status: 'dismissed', note: expect.stringContaining('kept request #41') },
      { id: 41, status: 'open', note: answer },
      { id: 42, status: 'dismissed', note: expect.stringContaining('kept request #41') },
    ]);
    expect(contextOf(41).pending_statements).toEqual([pending(81), pending(80)]);
  });

  it('leaves a second answered request active beside the first', () => {
    seed([
      { id: 50, question: '问一', fragments: '[90]', note: answer },
      { id: 51, question: '问二', fragments: '[90]', note: answer },
    ]);
    applyMigrations(getWritableDb());
    expect(state().map((r) => [r.status, r.note])).toEqual([
      ['open', answer],
      ['open', answer],
    ]);
  });

  it('leaves nothing to do on a second run, and on a database without duplicates', () => {
    applyMigrations(getWritableDb());
    seed(PRODUCTION_SHAPED);
    applyMigrations(getWritableDb());
    const after = state();

    const { applied } = applyMigrations(getWritableDb());

    expect(applied.filter((a) => a.includes('same-fragment'))).toEqual([]);
    expect(state()).toEqual(after);
  });
});
