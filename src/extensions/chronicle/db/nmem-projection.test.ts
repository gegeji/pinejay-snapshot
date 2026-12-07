import { afterEach, beforeEach, expect, it } from 'vitest';
import { getWritableDb } from './connection.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';
import { addStatements } from './statements.js';
import { addOccurrence } from './occurrences.js';
import { buildNmemProjection, projectionPages, staleProjectionIds } from './nmem-projection.js';

let testDir: string;
beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('nmem-projection-'));
});
afterEach(() => teardownChronicleTestDb(testDir));

it('projects attributed statement views and occurrences without old event summaries', () => {
  const db = getWritableDb();
  const fragment = Number(
    db.prepare(`INSERT INTO fragments(raw_text,conversation_date) VALUES ('我参加聚会，觉得开心。','2026-09-20')`).run()
      .lastInsertRowid,
  );
  const occurrence = addOccurrence({ title: '聚会', date: '2026-09-19', statementIds: [], reason: '归档' }, 'test').id;
  addStatements(
    [
      {
        fragment_id: fragment,
        subject_id: 1,
        kind: 'happened',
        content: '我参加聚会',
        excerpt: '我参加聚会',
        holder_id: 1,
        occurrence_id: occurrence,
        valid_from: '2026-09-19',
      },
      { fragment_id: fragment, subject_id: 1, kind: 'view', content: '觉得开心', excerpt: '觉得开心', holder_id: 1 },
    ],
    'projection test',
    'test',
  );
  const p = buildNmemProjection(db);
  const me = p.memories.find((m) => m.id === 'chr-en-1')!;
  expect(me.content).toContain('觉得开心');
  expect(me.content).toContain('讲述：2026-09-20');
  expect(me.content).toContain('有效：2026-09-19');
  expect(p.memories.find((m) => m.id === `chr-oc-${occurrence}`)?.content).toContain('我参加聚会');
  expect(p.links).toContainEqual(
    expect.objectContaining({ source: `chr-oc-${occurrence}`, target: 'chr-en-1', type: 'participant' }),
  );
  expect(p.memories.some((m) => /^chr-(ev|ob|jr|ls)-/.test(m.id))).toBe(false);
});

it('projects a relation told as ended as a past account, not a current link', () => {
  const db = getWritableDb();
  const fragment = Number(
    db
      .prepare(`INSERT INTO fragments(raw_text,conversation_date) VALUES ('新郎同前一个女朋友分手之后','2026-10-03')`)
      .run().lastInsertRowid,
  );
  const person = (name: string) =>
    Number(
      db
        .prepare(
          `INSERT INTO entities (type, canonical_name, display_name, first_mentioned, last_updated) VALUES ('person', ?, ?, '2026-10-03', '2026-10-03')`,
        )
        .run(name, name).lastInsertRowid,
    );
  const groom = person('林丙');
  const ex = person('林丙的前女友');
  addStatements(
    [
      {
        fragment_id: fragment,
        subject_id: ex,
        kind: 'fact',
        attribute: 'partner_of',
        object_id: groom,
        ended: true,
        content: '她是林丙的前女友，两人已经分手。',
        excerpt: '新郎同前一个女朋友分手之后',
        holder_id: 'unknown',
      },
    ],
    null,
    'test',
  );
  const p = buildNmemProjection(db);
  const page = p.memories.find((m) => m.id === `chr-en-${ex}`)!.content;
  expect(page).toMatch(/以往说法：\n- 她是林丙的前女友.*有效：未注明，已结束，结束时间未说/);
  expect(p.links.some((l) => l.type === 'partner_of')).toBe(false);
});

it('limits cleanup to exact owned projection IDs absent from the new projection', () => {
  const projection = {
    memories: [{ id: 'chr-en-1', title: '我', content: '新档案', layer: 'entities' as const }],
    links: [],
  };
  expect(
    staleProjectionIds(
      [
        { id: 'chr-ev-3', source: 'chronicle-export' },
        { id: 'chr-en-2', source: 'chronicle-export' },
        { id: 'chr-en-1', source: 'chronicle-export' },
        { id: 'chr-ob-7', source: 'manual' },
        { id: 'chr-ev-not-a-row', source: 'chronicle-export' },
      ],
      projection,
    ),
  ).toEqual(['chr-ev-3', 'chr-en-2']);
});

it('preserves oversized projections across bounded pages and cleans up obsolete pages', () => {
  const content = '一条陈述😀\n'.repeat(7000) + '结尾';
  const pages = projectionPages({ id: 'chr-en-1', title: '档案', content, layer: 'entities' });
  expect(pages.length).toBeGreaterThan(1);
  expect(pages.every((p) => p.content.length <= 30000)).toBe(true);
  expect(pages.map((p) => p.content).join('')).toBe(content);
  expect(pages[1].id).toBe('chr-en-1-part-2');
  expect(
    staleProjectionIds(
      [
        { id: 'chr-en-1-part-2', source: 'chronicle-export' },
        { id: 'chr-en-1-part-3', source: 'manual' },
      ],
      { memories: [pages[0]], links: [] },
    ),
  ).toEqual(['chr-en-1-part-2']);
  const longLine = projectionPages({
    id: 'chr-en-2',
    title: '长行',
    content: '字'.repeat(29999) + '😀'.repeat(4000),
    layer: 'entities',
  });
  expect(longLine[0].content).toHaveLength(29999);
  expect(longLine.map((p) => p.content).join('')).toBe('字'.repeat(29999) + '😀'.repeat(4000));
});
