import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resolveTargetNames } from './check-target-names.js';
import { getWritableDb } from './connection.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';

let testDir: string;

beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('check-names-'));
});

afterEach(() => {
  teardownChronicleTestDb(testDir);
});

function entity(name: string, type = 'person'): number {
  return Number(
    getWritableDb()
      .prepare(
        `INSERT INTO entities (type, canonical_name, display_name, first_mentioned, last_updated)
         VALUES (?, ?, ?, '2026-08-27', '2026-08-27')`,
      )
      .run(type, name, name).lastInsertRowid,
  );
}

function oldEvent(id: number, title: string | null): void {
  getWritableDb()
    .prepare(
      `INSERT INTO legacy_event_map (event_id, target_type, note, created_by, created_at, title)
       VALUES (?, 'none', '旧事件已拆成陈述', 'test', '2026-08-27T00:00:00Z', ?)`,
    )
    .run(id, title);
}

describe('resolveTargetNames', () => {
  it('names entity pairs, old events and record targets, and leaves unnamed targets out', () => {
    const a = entity('示例理工大学', 'organization');
    const b = entity('示例理工大学（新）', 'place');
    oldEvent(11, '订机票');
    oldEvent(12, '航班改签');
    oldEvent(13, null);
    const db = getWritableDb();
    const names = resolveTargetNames(db, [
      { targetType: 'entity_pair', targetId: `${a}:${b}` },
      { targetType: 'event_pair', targetId: '11:12' },
      { targetType: 'event_relation', targetId: 'er:1' },
      { targetType: 'record', targetId: 'events:11' },
      { targetType: 'event', targetId: '13' },
      { targetType: 'fragment', targetId: '9' },
      { targetType: 'entity', targetId: '99999' },
    ]);
    expect(names.get(`entity_pair|${a}:${b}`)).toEqual({
      refs: [
        { kind: 'entity', id: a, name: '示例理工大学', type: 'organization' },
        { kind: 'entity', id: b, name: '示例理工大学（新）', type: 'place' },
      ],
    });
    expect(names.get('event_pair|11:12')).toEqual({
      refs: [
        { kind: 'event', id: 11, name: '订机票', type: null },
        { kind: 'event', id: 12, name: '航班改签', type: null },
      ],
    });
    expect(names.has('event_relation|er:1')).toBe(false);
    expect(names.get('record|events:11')?.refs[0]?.name).toBe('订机票');
    expect(names.get('event|13')).toEqual({ refs: [{ kind: 'event', id: 13, name: null, type: null }] });
    expect(names.get('fragment|9')).toEqual({ refs: [{ kind: 'fragment', id: 9, name: null, type: null }] });
    expect(names.get('entity|99999')).toEqual({ refs: [{ kind: 'entity', id: 99999, name: null, type: null }] });
  });

  it('names a statement by its content and points it at its fragment', () => {
    const db = getWritableDb();
    const me = entity('喝茶的人');
    db.exec(`INSERT INTO fragments(id,raw_text,conversation_date) VALUES (41,'我喝茶。','2026-09-01');
      INSERT INTO statements(id,fragment_id,subject_id,kind,content,excerpt,said_at,holder_id,created_at,created_by,span_start,span_end)
      VALUES (42,41,${me},'happened','我喝茶','我喝茶','2026-09-01',${me},'2026-09-01','test',0,3);`);
    const names = resolveTargetNames(db, [
      { targetType: 'statement', targetId: '42' },
      { targetType: 'statement', targetId: '9999' },
    ]);
    expect(names.get('statement|42')).toEqual({
      refs: [{ kind: 'fragment', id: 41, name: '我喝茶', type: 'statement' }],
    });
    expect(names.has('statement|9999')).toBe(false);
  });
});
