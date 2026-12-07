import { afterEach, beforeEach, expect, it } from 'vitest';
import { getWritableDb } from './connection.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';
import { identityCandidates } from './identity-candidates.js';

let testDir: string;
beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('identity-'));
});
afterEach(() => teardownChronicleTestDb(testDir));

function entity(type: string, name: string, aliases: string[] = []): number {
  return Number(
    getWritableDb()
      .prepare(
        `INSERT INTO entities (type, canonical_name, display_name, aliases, first_mentioned, last_updated)
         VALUES (?, ?, ?, ?, '2026-10-01', '2026-10-01')`,
      )
      .run(type, name, name, JSON.stringify(aliases)).lastInsertRowid,
  );
}
const pair = (x: number, y: number) => (x < y ? `${x}:${y}` : `${y}:${x}`);
const signalsOf = (x: number, y: number) =>
  identityCandidates(getWritableDb()).find((c) => c.targetId === pair(x, y))?.signals;

it('recalls shared names across types and near names, but not ranked relatives or descriptions', () => {
  const school = entity('organization', '示例中学');
  const place = entity('place', '示例中学');
  const cousin = entity('person', '大表姐', ['示例寅']);
  const byName = entity('person', '示例寅');
  const one = entity('person', '示例羽');
  const other = entity('person', '示例宇');
  const elder = entity('person', '大姐');
  const second = entity('person', '二姐');
  const friend = entity('person', '示例乙');
  const friendsDad = entity('person', '示例乙男友父亲');
  const short = entity('person', '例乙');
  expect(signalsOf(school, place)).toEqual(['same-name']);
  expect(signalsOf(cousin, byName)).toEqual(['same-name']);
  expect(signalsOf(one, other)).toEqual(['name-one-char']);
  expect(signalsOf(elder, second)).toBeUndefined();
  expect(signalsOf(friend, friendsDad)).toBeUndefined();
  expect(signalsOf(friend, short)).toEqual(['name-contains']);
});

it('recalls a third parent, skips merged entities and pairs already judged different', () => {
  const child = entity('person', '小明');
  const parents = ['庚威', '壬娜', '癸芳'].map((n) => entity('person', n));
  const db = getWritableDb();
  const f = Number(
    db.prepare(`INSERT INTO fragments(raw_text, conversation_date) VALUES ('x', '2026-10-01')`).run().lastInsertRowid,
  );
  for (const p of parents)
    db.prepare(
      `INSERT INTO statements (fragment_id, span_start, span_end, excerpt, subject_id, kind, attribute, object_id, content, holder_id, said_at, rank, created_at, created_by)
       VALUES (?, 0, 1, 'x', ?, 'fact', 'parent_of', ?, 'x', 1, '2026-10-01', 'normal', '2026-10-01', 'test')`,
    ).run(f, p, child);
  expect(signalsOf(parents[0], parents[1])).toEqual(['too-many-parents']);
  const twin = entity('person', '示例羽');
  const twin2 = entity('person', '示例宇');
  db.prepare(
    `INSERT INTO entity_identity_links (entity_a, entity_b, status, reason, created_by, created_at) VALUES (?, ?, 'different', 'x', 'test', '2026-10-01')`,
  ).run(Math.min(twin, twin2), Math.max(twin, twin2));
  expect(signalsOf(twin, twin2)).toBeUndefined();
  const gone = entity('person', '示例羽［已并入］', ['示例羽']);
  db.prepare('UPDATE entities SET merged_into = ? WHERE id = ?').run(twin, gone);
  expect(signalsOf(twin, gone)).toBeUndefined();
});

it('changes a pair fingerprint when a name changes', () => {
  const a = entity('person', '示例羽');
  const b = entity('person', '示例宇');
  const before = identityCandidates(getWritableDb())[0].fingerprint;
  getWritableDb().prepare(`UPDATE entities SET aliases = '["阿骏"]' WHERE id = ?`).run(a);
  expect(identityCandidates(getWritableDb()).find((c) => c.targetId === pair(a, b))!.fingerprint).not.toBe(before);
});
