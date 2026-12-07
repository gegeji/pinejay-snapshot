import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { getWritableDb } from './connection.js';
import { applyReadOp } from './dispatch.js';
import { graphConnect, graphExpand } from './graph.js';
import { addStatements, retractStatement, USER_ENTITY_ID } from './statements.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';

let testDir: string;

beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('graph-'));
});

afterEach(() => {
  teardownChronicleTestDb(testDir);
});

function run(sql: string, ...params: unknown[]): number {
  return Number(
    getWritableDb()
      .prepare(sql)
      .run(...params).lastInsertRowid,
  );
}

function fragment(text: string): number {
  return run(
    `INSERT INTO fragments (raw_text, conversation_date, created_at) VALUES (?, '2026-08-27', '2026-08-27T00:00:00Z')`,
    text,
  );
}

function entity(name: string, type = 'person'): number {
  return run(
    `INSERT INTO entities (type, canonical_name, display_name, first_mentioned, last_updated)
     VALUES (?, ?, ?, '2026-08-27', '2026-08-27')`,
    type,
    name,
    name,
  );
}

function occurrence(title: string): number {
  return entity(title, 'occurrence');
}

function participates(occurrenceId: number, entityId: number): void {
  run(
    `INSERT INTO statements
       (fragment_id, span_start, span_end, excerpt, subject_id, object_id, kind, content, occurrence_id,
        holder_id, said_at, rank, created_at, created_by)
     VALUES ((SELECT id FROM fragments LIMIT 1), 0, 1, 'x', ?, ?, 'happened', 'x', ?, 1, '2026-08-27', 'normal',
             '2026-08-27', 'test')`,
    entityId,
    occurrenceId,
    occurrenceId,
  );
}

function partOf(child: number, parent: number): void {
  run(
    `INSERT INTO occurrence_parents (occurrence_id, parent_id, created_by, created_at) VALUES (?, ?, 'test', '2026-08-27')`,
    child,
    parent,
  );
}

interface Section {
  heading: string;
  table: { columns: string[]; rows: Array<Record<string, unknown>> };
}
const section = (r: { sections: Section[] }, heading: string) =>
  r.sections.find((s) => s.heading === heading)!.table.rows;
const nodeKeys = (r: { sections: Section[] }) =>
  section(r, 'nodes')
    .map((n) => n.node as string)
    .sort();

function auditWalkFixture() {
  const p1 = entity('甲');
  const p2 = entity('乙');
  fragment('占位原文');
  const e437 = occurrence('事件 437');
  const e436 = occurrence('事件 436');
  const e461 = occurrence('事件 461');
  participates(e437, p1);
  participates(e437, p2);
  participates(e436, p2);
  participates(e461, p2);
  partOf(e436, e437);
  return { p1, p2, e437, e436, e461 };
}

describe('graph_edges', () => {
  it('holds entity-valued statements and leaves out retracted and deprecated ones', () => {
    const f = fragment('甲的母亲是乙，甲住在广州。');
    const a = entity('甲');
    const b = entity('乙');
    const gz = entity('广州', 'place');
    const base = { fragment_id: f, subject_id: a, kind: 'fact', holder_id: USER_ENTITY_ID };
    const ids = addStatements(
      [
        { ...base, excerpt: '甲的母亲是乙', attribute: 'parent_of', object_id: b, content: '乙是甲的母亲。' },
        { ...base, excerpt: '甲住在广州', attribute: 'lives_in', object_id: gz, content: '甲住在广州。' },
      ],
      null,
      'a',
    ).ids as number[];

    const edges = () =>
      getWritableDb().prepare(`SELECT statement_id FROM graph_edges WHERE source = 'statement'`).all();
    expect(edges()).toHaveLength(2);

    retractStatement(ids[1], '抽错了', 'a');
    expect(edges()).toEqual([{ statement_id: ids[0] }]);

    getWritableDb().prepare(`UPDATE statements SET rank = 'deprecated' WHERE id = ?`).run(ids[0]);
    expect(edges()).toEqual([]);
  });

  it('follows a merged entity to the entity it was merged into', () => {
    const { p1, p2, e437 } = auditWalkFixture();
    const dup = entity('乙（重复）');
    getWritableDb().prepare(`UPDATE entities SET merged_into = ? WHERE id = ?`).run(p2, dup);
    participates(e437, dup);
    const from = getWritableDb()
      .prepare(`SELECT from_id FROM graph_edges WHERE source = 'statement' AND to_id = ?`)
      .all(e437);
    expect(from.map((r) => (r as { from_id: number }).from_id).sort()).toEqual([p1, p2, p2].sort());
    expect(
      getWritableDb().prepare(`SELECT 1 FROM graph_nodes WHERE node_type = 'entity' AND node_id = ?`).get(dup),
    ).toBeUndefined();
  });
});

describe('graph-expand', () => {
  it('reproduces the auditor walk: one hop reaches the participants, two hops their other events', () => {
    const { p1, p2, e437, e436, e461 } = auditWalkFixture();

    const one = graphExpand({ seed: `entity:${e437}`, hops: 1 });
    expect(nodeKeys(one)).toEqual([`entity:${p1}`, `entity:${p2}`, `entity:${e436}`, `entity:${e437}`].sort());

    const two = graphExpand({ seed: `entity:${e437}`, hops: 2 });
    expect(nodeKeys(two)).toContain(`entity:${e461}`);
    const meta = section(two, 'meta')[0];
    expect(meta.truncated).toBeNull();
    expect(meta.nodes).toBe(nodeKeys(two).length);
    const edges = section(two, 'edges');
    expect(new Set(edges.map((e) => `${e.from}>${e.to}>${e.edge_kind}`)).size).toBe(edges.length);
    expect(edges.every((e) => (e.hop as number) >= 1 && (e.hop as number) <= 2)).toBe(true);
  });

  it('filters by edge kind', () => {
    const { p1, p2, e437, e436 } = auditWalkFixture();
    const rel = graphExpand({ seed: `entity:${e437}`, hops: 2, edge_kinds: ['part_of_occurrence'] });
    expect(nodeKeys(rel)).toEqual([`entity:${e436}`, `entity:${e437}`].sort());
    expect(section(rel, 'edges').every((e) => e.edge_kind === 'part_of_occurrence')).toBe(true);
    const part = graphExpand({ seed: `entity:${e437}`, hops: 1, edge_kinds: ['statement'] });
    expect(nodeKeys(part)).toEqual([`entity:${p1}`, `entity:${p2}`, `entity:${e437}`].sort());
  });

  it('cuts at the caps and says so', () => {
    const { e437 } = auditWalkFixture();
    const byNodes = graphExpand({ seed: `entity:${e437}`, hops: 2, max_nodes: 2 });
    expect(section(byNodes, 'meta')[0].truncated).toBe('max_nodes');
    expect(nodeKeys(byNodes).length).toBeLessThanOrEqual(2);
    const byEdges = graphExpand({ seed: `entity:${e437}`, hops: 2, max_edges: 1 });
    expect(section(byEdges, 'meta')[0].truncated).toBe('max_edges');
    expect(section(byEdges, 'edges')).toHaveLength(1);
  });

  it('reports which reached nodes still have edges the result does not carry', () => {
    const { p2, e437 } = auditWalkFixture();
    const r = graphExpand({ seed: `entity:${e437}`, hops: 1 });
    const more = Object.fromEntries(section(r, 'unexpanded').map((u) => [u.node, u.unexpanded_edges]));
    expect(more[`entity:${p2}`]).toBe(2);
    const all = graphExpand({ seed: `entity:${e437}`, hops: 3 });
    expect(section(all, 'unexpanded')).toEqual([]);
  });

  it('slices statement edges by valid time', () => {
    const f = fragment('他 2018 年住广州，2020 年住深圳。');
    const he = entity('示例乙');
    const gz = entity('广州', 'place');
    const sz = entity('深圳', 'place');
    const at = (excerpt: string, place: number, year: string) => ({
      fragment_id: f,
      excerpt,
      subject_id: he,
      kind: 'fact',
      attribute: 'lives_in',
      object_id: place,
      valid_from: year,
      content: `示例乙 ${year} 年住在某地。`,
      holder_id: USER_ENTITY_ID,
    });
    addStatements([at('2018 年住广州', gz, '2018'), at('2020 年住深圳', sz, '2020')], null, 'a');
    const in2018 = graphExpand({ seed: `entity:${he}`, as_of: '2018-06-01' });
    expect(nodeKeys(in2018)).toEqual([`entity:${gz}`, `entity:${he}`].sort());
    const in2020 = graphExpand({ seed: `entity:${he}`, as_of: '2020-06-01' });
    expect(nodeKeys(in2020)).toEqual([`entity:${he}`, `entity:${sz}`].sort());
  });

  it('drops an edge told as ended from as_of slices on and after the day it was said', () => {
    const f = fragment('新郎同前一个女朋友分手之后，就搵咗而家嘅新娘');
    const said = '2026-08-27';
    const groom = entity('林丙');
    const ex = entity('林丙的前女友');
    addStatements(
      [
        {
          fragment_id: f,
          excerpt: '新郎同前一个女朋友分手之后',
          subject_id: ex,
          kind: 'fact',
          attribute: 'partner_of',
          object_id: groom,
          ended: true,
          content: '她是林丙的前女友，两人已经分手。',
          holder_id: 'unknown',
        },
      ],
      null,
      'a',
    );
    expect(nodeKeys(graphExpand({ seed: `entity:${ex}` }))).toContain(`entity:${groom}`);
    expect(section(graphExpand({ seed: `entity:${ex}` }), 'edges')[0]).toMatchObject({ ended: 1, valid_to: null });
    expect(nodeKeys(graphExpand({ seed: `entity:${ex}`, as_of: '2026-08-26' }))).toContain(`entity:${groom}`);
    expect(nodeKeys(graphExpand({ seed: `entity:${ex}`, as_of: said }))).toEqual([`entity:${ex}`]);
  });

  it('drops an edge told as ended on the day said even when its valid_to is a later-ending year', () => {
    const f = fragment('新郎今年同前一个女朋友分咗手');
    const said = '2026-08-27';
    const groom = entity('林丙');
    const ex = entity('林丙的前女友');
    addStatements(
      [
        {
          fragment_id: f,
          excerpt: '新郎今年同前一个女朋友分咗手',
          subject_id: ex,
          kind: 'fact',
          attribute: 'partner_of',
          object_id: groom,
          valid_to: '2026',
          ended: true,
          content: '她是林丙的前女友，两人今年分手。',
          holder_id: 'unknown',
        },
      ],
      null,
      'a',
    );
    expect(nodeKeys(graphExpand({ seed: `entity:${ex}`, as_of: '2026-08-26' }))).toContain(`entity:${groom}`);
    expect(nodeKeys(graphExpand({ seed: `entity:${ex}`, as_of: said }))).toEqual([`entity:${ex}`]);
    expect(nodeKeys(graphExpand({ seed: `entity:${ex}`, as_of: '2026-10-04' }))).toEqual([`entity:${ex}`]);
  });

  it('rejects malformed input and clamps hops', () => {
    expect(() => graphExpand({ seed: 'person:1' })).toThrow(/seed must be/);
    expect(() => graphExpand({ seed: 'event:1' })).toThrow(/seed must be/);
    expect(() => graphConnect({ from: 'entity:1', to: 'event:1' })).toThrow(/to must be/);
    expect(() => graphExpand({ seed: 'entity:1', hops: 0 })).toThrow(/positive integer/);
    expect(() => graphExpand({ seed: 'entity:1', as_of: '2018' })).toThrow(/as_of/);
    const { e437 } = auditWalkFixture();
    expect(section(graphExpand({ seed: `entity:${e437}`, hops: 99 }), 'meta')[0].hops).toBe(3);
  });
});

describe('hub nodes', () => {
  it('does not pass through the user entity unless asked to', () => {
    const { p1, e437 } = auditWalkFixture();
    const other = occurrence('只有我参与的事件');
    participates(other, USER_ENTITY_ID);
    participates(e437, USER_ENTITY_ID);

    const walk = graphExpand({ seed: `entity:${e437}`, hops: 2 });
    expect(nodeKeys(walk)).not.toContain(`entity:${USER_ENTITY_ID}`);
    expect(nodeKeys(walk)).not.toContain(`entity:${other}`);
    expect(section(walk, 'meta')[0].excluded).toBe(`entity:${USER_ENTITY_ID}`);

    const through = graphExpand({ seed: `entity:${e437}`, hops: 2, exclude_nodes: [] });
    expect(nodeKeys(through)).toContain(`entity:${other}`);

    expect(nodeKeys(graphExpand({ seed: `entity:${USER_ENTITY_ID}` }))).toContain(`entity:${e437}`);
    expect(nodeKeys(walk)).toContain(`entity:${p1}`);
  });

  it('says what connect left out, so no path is not mistaken for no connection', () => {
    const { p1, e437 } = auditWalkFixture();
    const other = occurrence('只经过我才相连的事件');
    participates(e437, USER_ENTITY_ID);
    participates(other, USER_ENTITY_ID);
    const r = graphConnect({ from: `entity:${p1}`, to: `entity:${other}` });
    expect(section(r, 'meta')[0]).toMatchObject({ found: 0, excluded: `entity:${USER_ENTITY_ID}` });
    const through = graphConnect({ from: `entity:${p1}`, to: `entity:${other}`, exclude_nodes: [] });
    expect(section(through, 'meta')[0].found).toBe(1);
  });

  it('connects through an excluded node only when it is an endpoint', () => {
    const { e437 } = auditWalkFixture();
    participates(e437, USER_ENTITY_ID);
    const direct = graphConnect({ from: `entity:${USER_ENTITY_ID}`, to: `entity:${e437}` });
    expect(section(direct, 'meta')[0].found).toBe(1);
  });
});

describe('graph-connect', () => {
  it('finds the shortest path in either direction and reports when there is none', () => {
    const { p1, e436, e461 } = auditWalkFixture();
    const r = graphConnect({ from: `entity:${p1}`, to: `entity:${e461}` });
    const meta = section(r, 'meta')[0];
    expect(meta.found).toBe(1);
    expect(meta.length).toBe(3);
    expect(section(r, 'path').map((e) => e.hop)).toEqual([1, 2, 3]);

    const lonely = entity('无关的人');
    const none = graphConnect({ from: `entity:${lonely}`, to: `entity:${e436}` });
    expect(section(none, 'meta')[0]).toMatchObject({ found: 0, length: 0, truncated: 0 });

    const tooShort = graphConnect({ from: `entity:${p1}`, to: `entity:${e461}`, max_hops: 2 });
    expect(section(tooShort, 'meta')[0].found).toBe(0);
  });

  it('terminates on a cycle and still finds the shorter way round', () => {
    const a = occurrence('环 A');
    const b = occurrence('环 B');
    const c = occurrence('环 C');
    partOf(a, b);
    partOf(b, c);
    partOf(c, a);
    const r = graphConnect({ from: `entity:${a}`, to: `entity:${c}` });
    expect(section(r, 'meta')[0]).toMatchObject({ found: 1, length: 1 });
  });
});

describe('nodes that are merged or missing', () => {
  it('walks from the entity a tombstone was merged into, and says so', () => {
    const { p2, e437 } = auditWalkFixture();
    const dup = entity('乙（重复）');
    getWritableDb().prepare(`UPDATE entities SET merged_into = ? WHERE id = ?`).run(p2, dup);
    const r = graphExpand({ seed: `entity:${dup}` });
    expect(section(r, 'meta')[0]).toMatchObject({ seed: `entity:${p2}`, seed_requested: `entity:${dup}` });
    expect(nodeKeys(r)).toContain(`entity:${e437}`);
    expect(section(graphConnect({ from: `entity:${dup}`, to: `entity:${e437}` }), 'meta')[0].found).toBe(1);
  });

  it('refuses a node that does not exist instead of returning an empty neighbourhood', () => {
    expect(() => graphExpand({ seed: 'entity:999999' })).toThrow(/does not exist/);
    expect(() => graphConnect({ from: 'entity:999999', to: 'entity:1' })).toThrow(/does not exist/);
  });

  it('carries an identity link to the entity a member was merged into', () => {
    const a = entity('丙');
    const b = entity('丙′');
    const target = entity('丙的正身');
    getWritableDb().prepare(`UPDATE entities SET merged_into = ? WHERE id = ?`).run(target, b);
    run(
      `INSERT INTO entity_identity_links (entity_a, entity_b, status, reason, created_by, created_at)
       VALUES (?, ?, 'pending', 'same name', 'test', '2026-09-30')`,
      Math.min(a, b),
      Math.max(a, b),
    );
    const edges = getWritableDb().prepare(`SELECT from_id, to_id FROM graph_edges WHERE source = 'identity'`).all();
    const ids = (edges as Array<{ from_id: number; to_id: number }>).flatMap((e) => [e.from_id, e.to_id]);
    expect(ids).not.toContain(b);
    expect(ids).toContain(target);
  });

  it('walks from an occurrence to the larger occurrence it belongs to, through a merge', () => {
    const day = entity('京都一日（2026-05-02）', 'occurrence');
    const trip = entity('京都旅行（2026-05-01）', 'occurrence');
    const tripCopy = entity('京都旅行（重复）', 'occurrence');
    run(
      `INSERT INTO occurrence_parents (occurrence_id, parent_id, created_by, created_at) VALUES (?, ?, 'test', '2026-09-30')`,
      day,
      tripCopy,
    );
    getWritableDb().prepare(`UPDATE entities SET merged_into = ? WHERE id = ?`).run(trip, tripCopy);
    const r = graphExpand({ seed: `entity:${day}`, hops: 1 });
    expect(nodeKeys(r)).toContain(`entity:${trip}`);
    expect(nodeKeys(r)).not.toContain(`entity:${tripCopy}`);
    expect(section(r, 'edges').map((e) => e.edge_kind)).toEqual(['part_of_occurrence']);
  });
});

describe('edge kind', () => {
  it('shows whether a statement edge is a fact or only a view', () => {
    const f = fragment('甲觉得乙是他的朋友。');
    const a = entity('甲');
    const b = entity('乙');
    addStatements(
      [
        {
          fragment_id: f,
          excerpt: '甲觉得乙是他的朋友',
          subject_id: a,
          kind: 'view',
          attribute: 'sibling_of',
          object_id: b,
          content: '甲认为乙是朋友。',
          holder_id: a,
        },
      ],
      null,
      'a',
    );
    const edge = section(graphExpand({ seed: `entity:${a}` }), 'edges')[0];
    expect(edge.statement_kind).toBe('view');
  });
});

describe('schema listing', () => {
  it('lists the graph views so the auditor can find them', () => {
    const r = applyReadOp({ op: 'schema', argv: [] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const tables = (r.payload as { sections: Section[] }).sections.find((s) => s.heading === 'tables')!.table.rows;
    const names = tables.map((t) => t.table_name);
    expect(names).toContain('graph_edges');
    expect(names).toContain('graph_nodes');
  });
});

describe('read op wiring', () => {
  it('serves graph-expand through the read dispatcher and reports bad JSON as invalid input', () => {
    const { e437 } = auditWalkFixture();
    const ok = applyReadOp({ op: 'graph-expand', argv: [JSON.stringify({ seed: `entity:${e437}` })] });
    expect(ok.ok).toBe(true);
    const bad = applyReadOp({ op: 'graph-expand', argv: ['{'] });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toMatch(/must be JSON/);
  });
});
