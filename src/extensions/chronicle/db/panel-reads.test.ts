import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getReadonlyDb, getWritableDb } from './connection.js';
import { applyReadOp, READ_OP_NAMES } from './dispatch.js';
import { listStatements, resolveLegacyEvent, viewFragment, viewStatement } from './panel-reads.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';

let dir: string;
let subject: number;
let object: number;
let occurrence: number;
let fragment: number;
let otherFragment: number;
let ids: number[];

beforeEach(() => {
  dir = setupChronicleTestDb('panel-reads-').testDir;
  const db = getWritableDb();
  const entity = (name: string, type: string) =>
    Number(
      db
        .prepare(
          `INSERT INTO entities
    (type, canonical_name, display_name, first_mentioned, last_updated) VALUES (?, ?, ?, '2026-01-01', '2026-01-01')`,
        )
        .run(type, name, name).lastInsertRowid,
    );
  subject = entity('主体', 'person');
  object = entity('宾语', 'person');
  occurrence = entity('聚餐', 'occurrence');
  const f = (text: string, day: string) =>
    Number(
      db
        .prepare(
          `INSERT INTO fragments
    (raw_text, conversation_date, created_at, source_message_ids, is_self) VALUES (?, ?, '2026-10-01T00:00:00Z', '["m1"]', 1)`,
        )
        .run(text, day).lastInsertRowid,
    );
  fragment = f('一起聚餐 100%_ 原话', '2026-09-01');
  otherFragment = f('再次讲述', '2026-09-02');
  ids = ['normal', 'deprecated', 'preferred', 'normal'].map((rank, i) =>
    Number(
      db
        .prepare(
          `INSERT INTO statements
    (fragment_id, span_start, span_end, excerpt, subject_id, object_id, kind, content, occurrence_id,
    holder_id, said_at, rank, created_at, created_by, retracted_at)
    VALUES (?, 0, 4, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-10-01T00:00:00Z', 'test', ?)`,
        )
        .run(
          i === 3 ? otherFragment : fragment,
          i === 3 ? '再次讲述' : '一起聚餐',
          subject,
          object,
          i === 2 ? 'view' : 'happened',
          i === 1 ? '100%_ 原话' : '聚餐',
          occurrence,
          subject,
          i === 3 ? '2026-09-02' : '2026-09-01',
          rank,
          i === 2 ? '2026-09-03' : null,
        ).lastInsertRowid,
    ),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  teardownChronicleTestDb(dir);
});

describe('panel statement reads', () => {
  it('counts every kind under the other filters, whichever kind is chosen', () => {
    const zero = { fact: 0, happened: 0, view: 0, plan: 0 };
    expect(listStatements({}).kind_counts).toEqual({ all: 3, ...zero, happened: 3 });
    expect(listStatements({ kind: 'view' })).toMatchObject({ total: 0, kind_counts: { all: 3, happened: 3 } });
    expect(listStatements({ kind: 'happened', limit: 1 })).toMatchObject({ total: 3, kind_counts: { all: 3 } });
    expect(listStatements({ retracted: true }).kind_counts).toEqual({ all: 4, ...zero, happened: 3, view: 1 });
    expect(listStatements({ retracted: true, rank: 'preferred' }).kind_counts).toEqual({ all: 1, ...zero, view: 1 });
    expect(listStatements({ q: '100%_' }).kind_counts).toMatchObject({ all: 1, happened: 1 });
  });

  it('lists globally with stable pages, total, historical ranks and bound literal filters', () => {
    const first = listStatements({ limit: 1 });
    expect(first).toMatchObject({ view: 'statements', total: 3, limit: 1, offset: 0, include_retracted: false });
    expect((first.rows as Array<{ id: number }>)[0].id).toBe(ids[3]);
    const next = listStatements({ offset: 1, limit: 1 });
    expect(next.rows).toMatchObject([{ id: ids[1], rank: 'deprecated' }]);
    expect(listStatements({ entity_id: object }).total).toBe(3);
    expect(
      listStatements({ occurrence_id: occurrence, holder_id: subject, since: '2026-09', until: '2026-09-01' }).total,
    ).toBe(2);
    expect(listStatements({ q: '100%_' }).rows).toMatchObject([{ id: ids[1] }]);
    expect(listStatements({ q: "' OR 1=1 --" }).total).toBe(0);
    expect(listStatements({ retracted: true, kind: 'view', rank: 'preferred' }).rows).toMatchObject([{ id: ids[2] }]);
    expect(listStatements({ include_retracted: true }).total).toBe(4);
    expect(listStatements({ limit: 200, offset: 50 })).toMatchObject({ rows: [], total: 3 });
    expect(next.rows).toMatchObject([
      {
        display: { subject: '主体', object: '宾语', holder: '主体', occurrence: '聚餐' },
        span: { start: 0, end: 4 },
        source_fragment: { id: fragment },
      },
    ]);
    const old = applyReadOp({ op: 'query-statements', argv: [JSON.stringify({ fragment_id: fragment })] });
    expect(old.ok && old.payload).toMatchObject({ columns: expect.any(Array), rows: [{ id: ids[0] }, { id: ids[1] }] });
    expect(applyReadOp({ op: 'list-statements', argv: ['{}'] })).toMatchObject({ ok: true, payload: { total: 3 } });
    for (const op of ['list-statements', 'view-fragment', 'resolve-legacy-event'])
      expect(READ_OP_NAMES.has(op)).toBe(true);
  });

  it('rejects invalid filters as input failures, especially string booleans', () => {
    for (const filter of [
      { retracted: 'false' },
      { include_retracted: 'true' },
      { retracted: 1 },
      { retracted: true, include_retracted: false },
      { limit: 201 },
      { offset: -1 },
      { limit: '10' },
      { entity_id: false },
      { kind: 'observation' },
      { rank: 'other' },
      { q: {} },
      { since: '2026-02-30' },
      { since: '2026-10', until: '2026-09' },
      { unexpected: 1 },
    ]) {
      expect(applyReadOp({ op: 'list-statements', argv: [JSON.stringify(filter)] })).toMatchObject({
        ok: false,
        code: 'CHRONICLE_INVALID_INPUT',
      });
    }
    for (const raw of ['null', '[]', '{']) {
      expect(applyReadOp({ op: 'list-statements', argv: [raw] })).toMatchObject({
        ok: false,
        code: 'CHRONICLE_INVALID_INPUT',
      });
    }
  });

  it('returns original source and bidirectional clickable links without reading legacy facts', () => {
    const db = getWritableDb();
    for (const [from, to, kind] of [
      [ids[3], ids[0], 'retells'],
      [ids[0], ids[1], 'corrects'],
      [ids[2], ids[3], 'contradicts'],
    ]) {
      db.prepare(
        'INSERT INTO statement_links (from_id, to_id, kind, created_by, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run(from, to, kind, 'test', '2026-10-01');
    }
    db.prepare(
      `INSERT INTO source_documents (title, document_type, raw_content, source_fragment_id, created_at)
      VALUES ('日记原稿', 'diary', '原稿', ?, '2026-10-01')`,
    ).run(fragment);
    const reader = getReadonlyDb();
    const prepare = vi.spyOn(reader, 'prepare');
    const result = viewFragment({ fragment_id: fragment }, reader);
    expect(result).toMatchObject({
      view: 'fragment',
      fragment: {
        raw_text: '一起聚餐 100%_ 原话',
        said_at: '2026-09-01',
        created_at: '2026-10-01T00:00:00Z',
        is_self: 1,
      },
      source: { documents: [{ title: '日记原稿' }] },
      statements: [{ id: ids[0] }, { id: ids[1] }, { id: ids[2] }],
    });
    expect(result.references).toHaveLength(3);
    expect(result.references).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          from_href: `/m/chronicle/fragment/${otherFragment}#statement-${ids[3]}`,
          to_fragment_id: fragment,
        }),
      ]),
    );
    expect(
      prepare.mock.calls.every(([sql]) => !/\b(events|observations|fragment_events|entity_relations)\b/.test(sql)),
    ).toBe(true);
    expect(applyReadOp({ op: 'view-fragment', argv: ['{"fragment_id":999999}'] })).toMatchObject({
      ok: false,
      code: 'CHRONICLE_NOT_FOUND',
    });
  });

  it('preserves all legacy targets, follows merges and rejects cycles', () => {
    const db = getWritableDb();
    const insert = db.prepare(`INSERT INTO legacy_event_map
      (event_id, target_type, target_id, target_date, note, created_by, created_at) VALUES (975, ?, ?, ?, ?, 'test', '2026-10-01')`);
    insert.run('none', null, null, '无去处');
    insert.run('day', null, '2026-09-01', null);
    insert.run('entity', subject, null, null);
    insert.run('occurrence', occurrence, null, null);
    insert.run('occurrence', occurrence, null, '第二个映射');
    db.prepare('UPDATE entities SET merged_into = ? WHERE id = ?').run(object, subject);
    expect(resolveLegacyEvent({ legacy_event_id: 975 })).toMatchObject({
      view: 'legacy-event-resolution',
      legacy_event_id: 975,
      targets: [
        { target_type: 'none' },
        { target_type: 'day', target_date: '2026-09-01' },
        { target_type: 'entity', target_id: subject, resolved_target_id: object },
        { target_type: 'occurrence', resolved_target_id: occurrence },
        { target_type: 'occurrence' },
      ],
    });
    db.prepare('UPDATE entities SET merged_into = ? WHERE id = ?').run(subject, object);
    expect(applyReadOp({ op: 'resolve-legacy-event', argv: ['{"legacy_event_id":975}'] })).toMatchObject({
      ok: false,
      code: 'CHRONICLE_INVALID_INPUT',
    });
    expect(applyReadOp({ op: 'resolve-legacy-event', argv: ['{"legacy_event_id":976}'] })).toMatchObject({
      ok: false,
      code: 'CHRONICLE_NOT_FOUND',
    });
  });
});

describe('viewStatement', () => {
  it('reads one statement with its state, both link directions and rank changes', () => {
    const db = getWritableDb();
    const [corrected, , , correcting] = ids;
    db.prepare(
      `INSERT INTO statement_links (from_id, to_id, kind, created_by, created_at)
       VALUES (?, ?, 'corrects', 'test', '2026-10-02T00:00:00Z')`,
    ).run(correcting, corrected);
    db.prepare(
      `INSERT INTO statement_rank_changes
       (statement_id, old_rank, new_rank, basis_statement_id, effective_at, changed_by, changed_at, reason)
       VALUES (?, 'normal', 'deprecated', ?, '2026-10-02', 'test', '2026-10-02T00:00:00Z', 'corrected')`,
    ).run(corrected, correcting);

    const target = viewStatement({ statement_id: corrected }) as any;
    expect(target).toMatchObject({
      view: 'statement',
      statement: { id: corrected, rank: 'normal', retracted_at: null },
    });
    expect(target.links).toMatchObject([{ kind: 'corrects', from_id: correcting, to_id: corrected }]);
    expect(target.rank_changes).toMatchObject([
      { old_rank: 'normal', new_rank: 'deprecated', basis_statement_id: correcting, reason: 'corrected' },
    ]);

    const source = viewStatement({ statement_id: correcting }) as any;
    expect(source.links).toMatchObject([{ from_id: correcting, to_id: corrected }]);
    expect(source.rank_changes).toEqual([]);
  });

  it('keeps a withdrawn statement readable with its reason', () => {
    getWritableDb()
      .prepare(`UPDATE statements SET retracted_at = '2026-10-03T00:00:00Z', retracted_reason = 'wrong' WHERE id = ?`)
      .run(ids[0]);
    expect(viewStatement({ statement_id: ids[0] })).toMatchObject({
      statement: { id: ids[0], retracted_at: '2026-10-03T00:00:00Z', retracted_reason: 'wrong' },
    });
  });

  it('answers not found through the read op and rejects a bad number', () => {
    expect(applyReadOp({ op: 'view-statement', argv: ['{"statement_id":999999}'] })).toMatchObject({
      ok: false,
      code: 'CHRONICLE_NOT_FOUND',
    });
    expect(applyReadOp({ op: 'view-statement', argv: ['{"statement_id":0}'] })).toMatchObject({
      ok: false,
      code: 'CHRONICLE_INVALID_INPUT',
    });
  });
});
