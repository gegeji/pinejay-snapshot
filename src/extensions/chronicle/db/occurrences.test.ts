import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { getWritableDb } from './connection.js';
import { applyReadOp, applyWriteOp } from './dispatch.js';
import {
  addOccurrence,
  assignOccurrence,
  mapLegacyEvent,
  queryOccurrences,
  setOccurrenceParent,
} from './occurrences.js';
import { mergeEntity, unmergeEntity } from './merges.js';
import { addStatements, retractStatement, USER_ENTITY_ID } from './statements.js';
import { deleteEntity, deleteFragment } from './updates-deletes.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';

let testDir: string;

beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('occurrences-'));
});

afterEach(() => {
  teardownChronicleTestDb(testDir);
});

const TEXT = '模拟卷 128 分，满分 180，听力扣得最多。周六去图书馆还书。';

function fragment(text: string): number {
  const info = getWritableDb()
    .prepare(
      `INSERT INTO fragments (raw_text, conversation_date, created_at) VALUES (?, '2026-08-12', '2026-08-12T00:00:00Z')`,
    )
    .run(text);
  return Number(info.lastInsertRowid);
}

function entity(name: string, type = 'person'): number {
  const info = getWritableDb()
    .prepare(
      `INSERT INTO entities (type, canonical_name, display_name, first_mentioned, last_updated)
       VALUES (?, ?, ?, '2026-08-12', '2026-08-12')`,
    )
    .run(type, name, name);
  return Number(info.lastInsertRowid);
}

function threeStatements(): number[] {
  const f = fragment(TEXT);
  const me = USER_ENTITY_ID;
  return addStatements(
    [
      {
        fragment_id: f,
        excerpt: '模拟卷 128 分，满分 180',
        subject_id: me,
        kind: 'happened',
        content: '你模拟卷得 128 分。',
        holder_id: me,
      },
      {
        fragment_id: f,
        excerpt: '听力扣得最多',
        subject_id: me,
        kind: 'view',
        content: '你觉得听力失分最多。',
        holder_id: me,
      },
      {
        fragment_id: f,
        excerpt: '周六去图书馆还书',
        subject_id: me,
        kind: 'plan',
        content: '你周六要去图书馆还书。',
        holder_id: me,
      },
    ],
    null,
    'test',
  ).ids;
}

function filedUnder(id: number): number | null {
  return (
    getWritableDb().prepare('SELECT occurrence_id FROM statements WHERE id = ?').get(id) as {
      occurrence_id: number | null;
    }
  ).occurrence_id;
}

describe('addOccurrence', () => {
  it('creates an occurrence named by title and date and files the statements under it', () => {
    const [a, b] = threeStatements();
    const { id } = addOccurrence(
      { title: 'N3 模拟卷评估', date: '2026-08-12', statementIds: [a as number, b as number], reason: '同一次模拟卷' },
      'test',
    );
    const row = getWritableDb().prepare('SELECT type, canonical_name, display_name FROM entities WHERE id = ?').get(id);
    expect(row).toEqual({
      type: 'occurrence',
      canonical_name: 'N3 模拟卷评估（2026-08-12）',
      display_name: 'N3 模拟卷评估',
    });
    expect(filedUnder(a as number)).toBe(id);
    expect(filedUnder(b as number)).toBe(id);
    const audits = getWritableDb()
      .prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE table_name = 'statements' AND action = 'UPDATE'`)
      .get() as { n: number };
    expect(audits.n).toBe(2);
  });

  it('refuses a bad date and leaves no entity behind', () => {
    const [a] = threeStatements();
    expect(() => addOccurrence({ title: 'x', date: '8月', statementIds: [a as number], reason: 'r' }, 'test')).toThrow(
      /YYYY/,
    );
    expect(
      (getWritableDb().prepare(`SELECT COUNT(*) AS n FROM entities WHERE type = 'occurrence'`).get() as { n: number })
        .n,
    ).toBe(0);
  });
});

describe('assignOccurrence', () => {
  it('refuses to refile a statement filed elsewhere unless asked to move it', () => {
    const [a, b, c] = threeStatements() as [number, number, number];
    const first = addOccurrence({ title: '模拟卷', date: '2026-08', statementIds: [a], reason: 'r' }, 'test').id;
    const second = addOccurrence({ title: '还书', date: '2026-08', statementIds: [c], reason: 'r' }, 'test').id;
    expect(() => assignOccurrence({ statementIds: [a, b], occurrenceId: second, reason: 'r' }, 'test')).toThrow(
      /filed under occurrence/,
    );
    expect(filedUnder(b)).toBeNull();
    assignOccurrence({ statementIds: [a], occurrenceId: second, move: true, reason: '其实是同一件事' }, 'test');
    expect(filedUnder(a)).toBe(second);
    assignOccurrence({ statementIds: [a], occurrenceId: null, reason: '不属于任何一件事' }, 'test');
    expect(filedUnder(a)).toBeNull();
    expect(first).not.toBe(second);
  });

  it('refuses a retracted statement and a target that is not an occurrence', () => {
    const [a, b] = threeStatements() as [number, number, number];
    const person = entity('小林老师');
    expect(() => assignOccurrence({ statementIds: [a], occurrenceId: person, reason: 'r' }, 'test')).toThrow(
      /not an occurrence/,
    );
    retractStatement(b, '抽错', 'test');
    const occ = addOccurrence({ title: '模拟卷', date: null, statementIds: [a], reason: 'r' }, 'test').id;
    expect(() => assignOccurrence({ statementIds: [b], occurrenceId: occ, reason: 'r' }, 'test')).toThrow(/retracted/);
  });

  it('is reachable through the writer entry point with named fields', () => {
    const [a] = threeStatements();
    const res = applyWriteOp({
      op: 'add-occurrence',
      argv: [],
      fields: { title: '模拟卷', date: '2026-08-12', statement_ids: [a], reason: '字段形式' },
      actor: '编纂官',
    });
    expect(res.ok).toBe(true);
  });
});

describe('setOccurrenceParent', () => {
  it('files an occurrence under a larger one and refuses a loop', () => {
    const [a, b] = threeStatements() as [number, number, number];
    const stretch = addOccurrence({ title: '写综述', date: '2026-05-12', statementIds: [], reason: '两周' }, 'test').id;
    const day = addOccurrence({ title: '同步大纲', date: '2026-05-13', statementIds: [a], reason: 'r' }, 'test').id;
    const hour = addOccurrence({ title: '改引言', date: '2026-05-13', statementIds: [b], reason: 'r' }, 'test').id;
    setOccurrenceParent({ occurrenceId: day, parentId: stretch, reason: '那两周里的一天' }, 'test');
    setOccurrenceParent({ occurrenceId: hour, parentId: day, reason: 'r' }, 'test');
    expect(() => setOccurrenceParent({ occurrenceId: stretch, parentId: hour, reason: 'r' }, 'test')).toThrow(
      /cannot also contain/,
    );
    expect(() => setOccurrenceParent({ occurrenceId: hour, parentId: stretch, reason: 'r' }, 'test')).toThrow(
      /pass replace/,
    );
    const audits = () =>
      (
        getWritableDb()
          .prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE table_name = 'occurrence_parents'`)
          .get() as { n: number }
      ).n;
    const before = audits();
    setOccurrenceParent({ occurrenceId: hour, parentId: day, reason: '没变' }, 'test');
    expect(audits()).toBe(before);
    setOccurrenceParent({ occurrenceId: hour, parentId: null, reason: '不是那天的事' }, 'test');
    const rows = getWritableDb().prepare('SELECT occurrence_id, parent_id FROM occurrence_parents').all();
    expect(rows).toEqual([{ occurrence_id: day, parent_id: stretch }]);
  });
});

describe('attribute list', () => {
  it('no longer offers part_of: belonging to a larger occurrence is filing, not a statement', () => {
    const keys = getWritableDb().prepare('SELECT key FROM attributes').all() as Array<{ key: string }>;
    expect(keys.map((k) => k.key)).not.toContain('part_of');
  });
});

describe('queryOccurrences', () => {
  it('finds occurrences by date range, entity, title words and shows the parent', () => {
    const [a, b, c] = threeStatements() as [number, number, number];
    const trip = addOccurrence({ title: '槟城之行', date: '2026-05', statementIds: [], reason: 'r' }, 'test').id;
    const exam = addOccurrence({ title: '模拟卷', date: '2026-08-12', statementIds: [a, b], reason: 'r' }, 'test').id;
    const books = addOccurrence({ title: '还书', date: '2026-08-15', statementIds: [c], reason: 'r' }, 'test').id;
    setOccurrenceParent({ occurrenceId: exam, parentId: trip, reason: 'r' }, 'test');
    const ids = (f: Parameters<typeof queryOccurrences>[0]) => queryOccurrences(f).rows.map((r) => r.id);
    expect(ids({ from: '2026-08-13' })).toEqual([books]);
    expect(ids({ from: '2026-08', to: '2026-08-12' })).toEqual([exam]);
    expect(ids({ from: '2026-05-03', to: '2026-05-31' })).toEqual([trip]);
    expect(ids({ q: '模拟' })).toEqual([exam]);
    expect(ids({ entity_id: USER_ENTITY_ID })).toEqual([books, exam]);
    const row = queryOccurrences({ q: '模拟' }).rows[0];
    expect(row).toMatchObject({
      title: '模拟卷',
      date: '2026-08-12',
      parent_id: trip,
      parent_title: '槟城之行',
      statements: 2,
    });
    expect(() => queryOccurrences({ from: '8月' })).toThrow(/YYYY/);
    expect(queryOccurrences({ limit: 'many' as unknown as number }).rows).toHaveLength(3);
  });
});

describe('legacy_event_map', () => {
  it('requires a reason for an event that goes nowhere and a date for a day', () => {
    expect(() => mapLegacyEvent(7, { type: 'none', note: ' ' }, 'test')).toThrow(/note/);
    expect(() => mapLegacyEvent(7, { type: 'day', date: '2026-09' }, 'test')).toThrow(/YYYY-MM-DD/);
    mapLegacyEvent(7, { type: 'day', date: '2026-09-17' }, 'test');
    mapLegacyEvent(8, { type: 'none', note: '只是心情记录' }, 'test');
    expect((getWritableDb().prepare('SELECT COUNT(*) AS n FROM legacy_event_map').get() as { n: number }).n).toBe(2);
  });
});

describe('readers that list entities', () => {
  it('leave occurrences out of the entity list', () => {
    const [a] = threeStatements();
    addOccurrence({ title: '模拟卷', date: '2026-08-12', statementIds: [a as number], reason: 'r' }, 'test');
    const res = applyReadOp({ op: 'list-entities', argv: [] });
    expect(res.ok).toBe(true);
    const rows = res.ok ? (res.payload as { rows: Array<{ type: string }> }).rows : [];
    expect(rows.map((r) => r.type)).toContain('person');
    expect(rows.map((r) => r.type)).not.toContain('occurrence');
  });
});

describe('merging and deleting with the statement layer', () => {
  const where = (id: number) =>
    getWritableDb().prepare('SELECT subject_id, holder_id, occurrence_id FROM statements WHERE id = ?').get(id);

  it('moves statements and names to the kept person and puts them back on unmerge', () => {
    const f = fragment('阿杰说他下周去大阪。');
    const jie = entity('阿杰');
    const jie2 = entity('示例杰');
    const [s1, s2] = addStatements(
      [
        {
          fragment_id: f,
          excerpt: '阿杰说他下周去大阪',
          subject_id: jie,
          subject_as: '阿杰',
          kind: 'plan',
          content: '阿杰打算下周去大阪。',
          holder_id: jie,
        },
        {
          fragment_id: f,
          excerpt: '阿杰',
          subject_id: jie,
          kind: 'fact',
          attribute: 'name',
          value: '阿杰',
          content: '他叫阿杰。',
          holder_id: USER_ENTITY_ID,
        },
      ],
      null,
      'test',
    ).ids as [number, number];
    mergeEntity({ mergedId: jie, canonicalId: jie2, reason: '同一人' }, 'test');
    expect(where(s1)).toMatchObject({ subject_id: jie2, holder_id: jie2 });
    expect(where(s2)).toMatchObject({ subject_id: jie2, holder_id: USER_ENTITY_ID });
    expect(getWritableDb().prepare('SELECT entity_id FROM entity_names WHERE name = ?').get('阿杰')).toEqual({
      entity_id: jie2,
    });
    const merge = getWritableDb().prepare('SELECT id FROM entity_merges ORDER BY id DESC').get() as { id: number };
    unmergeEntity({ mergeId: merge.id, reason: '不是同一人' }, 'test');
    expect(where(s1)).toMatchObject({ subject_id: jie, holder_id: jie });
    expect(getWritableDb().prepare('SELECT entity_id FROM entity_names WHERE name = ?').get('阿杰')).toEqual({
      entity_id: jie,
    });
  });

  it('moves an occurrence’s statements, parts and place under a larger one', () => {
    const [a, b, c] = threeStatements() as [number, number, number];
    const trip = addOccurrence({ title: '大阪之行', date: '2026-08', statementIds: [], reason: 'r' }, 'test').id;
    const day1 = addOccurrence({ title: '模拟卷那晚', date: '2026-08-12', statementIds: [a], reason: 'r' }, 'test').id;
    const day1b = addOccurrence({ title: '模拟卷', date: '2026-08-12', statementIds: [b], reason: 'r' }, 'test').id;
    const part = addOccurrence({ title: '还书', date: '2026-08-13', statementIds: [c], reason: 'r' }, 'test').id;
    setOccurrenceParent({ occurrenceId: day1b, parentId: trip, reason: 'r' }, 'test');
    setOccurrenceParent({ occurrenceId: part, parentId: day1b, reason: 'r' }, 'test');
    mergeEntity({ mergedId: day1b, canonicalId: day1, reason: '同一晚' }, 'test');
    expect(where(b)).toMatchObject({ occurrence_id: day1 });
    const parents = getWritableDb()
      .prepare('SELECT occurrence_id, parent_id FROM occurrence_parents ORDER BY occurrence_id')
      .all();
    expect(parents).toEqual([
      { occurrence_id: day1, parent_id: trip },
      { occurrence_id: part, parent_id: day1 },
    ]);
    const merge = getWritableDb().prepare('SELECT id FROM entity_merges ORDER BY id DESC').get() as { id: number };
    unmergeEntity({ mergeId: merge.id, reason: '分开' }, 'test');
    expect(where(b)).toMatchObject({ occurrence_id: day1b });
    const restored = getWritableDb()
      .prepare('SELECT occurrence_id, parent_id FROM occurrence_parents ORDER BY occurrence_id')
      .all();
    expect(restored).toEqual([
      { occurrence_id: day1b, parent_id: trip },
      { occurrence_id: part, parent_id: day1b },
    ]);
  });

  it('refuses to merge an occurrence into one further up or down its own chain', () => {
    const [a, b] = threeStatements() as [number, number, number];
    const trip = addOccurrence({ title: '大阪之行', date: '2026-08', statementIds: [], reason: 'r' }, 'test').id;
    const day = addOccurrence({ title: '模拟卷那晚', date: '2026-08-12', statementIds: [a], reason: 'r' }, 'test').id;
    const hour = addOccurrence({ title: '模拟卷', date: '2026-08-12', statementIds: [b], reason: 'r' }, 'test').id;
    setOccurrenceParent({ occurrenceId: day, parentId: trip, reason: 'r' }, 'test');
    setOccurrenceParent({ occurrenceId: hour, parentId: day, reason: 'r' }, 'test');
    expect(() => mergeEntity({ mergedId: hour, canonicalId: trip, reason: 'r' }, 'test')).toThrow(/further up/);
    expect(() => mergeEntity({ mergedId: trip, canonicalId: hour, reason: 'r' }, 'test')).toThrow(/further up/);
    mergeEntity({ mergedId: hour, canonicalId: day, reason: '同一晚' }, 'test');
    expect(where(b)).toMatchObject({ occurrence_id: day });
  });

  it('refuses an unmerge whose restored rows would close a loop', () => {
    const occ = (title: string, date: string) =>
      addOccurrence({ title, date, statementIds: [], reason: 'r' }, 'test').id;
    const p = occ('出差', '2026-08');
    const m = occ('第一天', '2026-08-01');
    const c = occ('开会', '2026-08-01');
    const k = occ('到达那天', '2026-08-01');
    setOccurrenceParent({ occurrenceId: m, parentId: p, reason: 'r' }, 'test');
    setOccurrenceParent({ occurrenceId: c, parentId: m, reason: 'r' }, 'test');
    mergeEntity({ mergedId: m, canonicalId: k, reason: '同一天' }, 'test');
    setOccurrenceParent({ occurrenceId: k, parentId: null, reason: 'r' }, 'test');
    setOccurrenceParent({ occurrenceId: p, parentId: c, reason: 'r' }, 'test');
    const merge = getWritableDb().prepare('SELECT id FROM entity_merges ORDER BY id DESC').get() as { id: number };
    expect(() => unmergeEntity({ mergeId: merge.id, reason: '分开' }, 'test')).toThrow(/cannot unmerge/);
  });

  it('stops walking a chain that already loops instead of hanging', () => {
    const one = addOccurrence({ title: '甲', date: '2026-08-01', statementIds: [], reason: 'r' }, 'test').id;
    const two = addOccurrence({ title: '乙', date: '2026-08-02', statementIds: [], reason: 'r' }, 'test').id;
    const three = addOccurrence({ title: '丙', date: '2026-08-03', statementIds: [], reason: 'r' }, 'test').id;
    const ins = getWritableDb().prepare(
      `INSERT INTO occurrence_parents (occurrence_id, parent_id, created_by, created_at) VALUES (?, ?, 'test', '2026-08-01')`,
    );
    ins.run(one, two);
    ins.run(two, one);
    setOccurrenceParent({ occurrenceId: three, parentId: one, reason: 'r' }, 'test');
    const row = getWritableDb().prepare('SELECT parent_id FROM occurrence_parents WHERE occurrence_id = ?').get(three);
    expect(row).toEqual({ parent_id: one });
  });

  it('refuses to delete an entity or fragment that statements still name', () => {
    const f = fragment('阿杰说他下周去大阪。');
    const jie = entity('阿杰');
    addStatements(
      [
        {
          fragment_id: f,
          excerpt: '阿杰说他下周去大阪',
          subject_id: jie,
          kind: 'plan',
          content: '阿杰打算下周去大阪。',
          holder_id: jie,
        },
      ],
      null,
      'test',
    );
    expect(() => deleteEntity({ id: jie, reason: 'r' }, 'test')).toThrow(/statements .* name it/);
    expect(() => deleteFragment({ id: f, reason: 'r' }, 'test')).toThrow(/statements#/);
    const said = getWritableDb().prepare('SELECT id FROM statements WHERE subject_id = ?').get(jie) as { id: number };
    retractStatement(said.id, '抽错', 'test');
    expect(() => deleteEntity({ id: jie, reason: 'r' }, 'test')).toThrow(/merge it into the entity it really is/i);
  });
});
