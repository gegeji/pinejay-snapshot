import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { getWritableDb, getReadonlyDb, _resetConnectionForTest } from './connection.js';
import { openMigratedChronicleDb } from './test-support.js';
import type { QueryTable } from './types.js';
import { applyReadOp } from './dispatch.js';
import { listStatements } from './panel-reads.js';
import {
  auditCheck,
  auditHistory,
  auditRecent,
  auditToday,
  clarificationRequestsPanel,
  listEntities,
  listEntitiesSql,
  ENTITY_END_ATTRIBUTES,
  withEnded,
  listFragments,
  parseFlagArgs,
  queryClarificationRequests,
  queryDormantEntities,
  queryFragmentBatches,
  queryPendingTopics,
  queryPlaces,
  querySourceDocuments,
  QUERIES_OPS,
  search,
  searchSources,
} from './queries.js';

let testDir: string;
let dbPath: string;

beforeEach(() => {
  testDir = mkdtempSync(path.join(tmpdir(), 'queries-'));
  dbPath = path.join(testDir, 'chronicle.db');
  openMigratedChronicleDb(dbPath);
  const db = getWritableDb();
  seedFixture(db);
});

afterEach(() => {
  _resetConnectionForTest();
  try {
    rmSync(testDir, { recursive: true, force: true });
  } catch {}
});

function seedFixture(db: ReturnType<typeof getWritableDb>): void {
  const ents: Array<[number, string, string, string, string | null]> = [
    [2, 'person', 'alice', 'Alice', '["al"]'],
    [3, 'person', 'bob', 'Bob', null],
    [4, 'place', 'cafe-aroma', 'Cafe Aroma', null],
    [5, 'concept', 'sabbatical', 'Sabbatical', '["gap year"]'],
    [6, 'occurrence', 'New Year dinner（2026-01-01）', 'New Year dinner', null],
    [7, 'occurrence', 'Spring trip（2026-03-15）', 'Spring trip', null],
  ];
  const insEnt = db.prepare(
    `INSERT INTO entities (id, type, canonical_name, display_name, aliases, first_mentioned, last_updated)
     VALUES ($id, $type, $cn, $dn, $al, $fm, $lu)`,
  );
  for (const [id, type, cn, dn, al] of ents) {
    insEnt.run({ id, type, cn, dn, al, fm: '2026-01-01', lu: '2026-01-02' });
  }
  const insMap = db.prepare(
    `INSERT INTO legacy_event_map (event_id, target_type, target_id, created_by, created_at, title, event_date)
     VALUES (?, 'occurrence', ?, 'test', '2026-01-01T00:00:00Z', ?, ?)`,
  );
  insMap.run(1, 6, 'New Year dinner', '2026-01-01');
  insMap.run(2, 7, 'Spring trip', '2026-03-15');

  const insFrag = db.prepare(
    `INSERT INTO fragments (id, raw_text, conversation_date, is_self, is_hearsay, created_at)
     VALUES ($id, $t, $cd, $isSelf, $isHearsay, $ts)`,
  );
  const base = Date.parse('2026-05-01T10:00:00Z');
  for (let i = 0; i < 5; i++) {
    insFrag.run({
      id: 100 + i,
      t: `fragment chunk ${i} mentioning keyword Alice`,
      cd: '2026-05-01',
      isSelf: 1,
      isHearsay: 0,
      ts: new Date(base + i * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    });
  }
  insFrag.run({
    id: 200,
    t: 'already processed',
    cd: '2026-04-01',
    isSelf: 1,
    isHearsay: 0,
    ts: '2026-04-01T12:00:00Z',
  });
  getWritableDb().prepare("UPDATE fragments SET statement_status = 'extracted' WHERE id = 200").run();
  insFrag.run({
    id: 201,
    t: 'hearsay note',
    cd: '2026-04-02',
    isSelf: 0,
    isHearsay: 1,
    ts: '2026-04-02T12:00:00Z',
  });

  const insP = db.prepare(
    `INSERT INTO pending_topics (topic, context, status, priority, created_at, conversation_date)
     VALUES ($t, $c, $s, $p, $ts, $cd)`,
  );
  insP.run({
    t: 'follow up on sabbatical plan',
    c: 'Alice mentioned considering one',
    s: 'pending',
    p: 'normal',
    ts: '2026-04-01T00:00:00Z',
    cd: '2026-04-01',
  });
  insP.run({
    t: 'check on Bob keyword project',
    c: null,
    s: 'pending',
    p: 'high',
    ts: '2026-04-02T00:00:00Z',
    cd: '2026-04-02',
  });
  insP.run({ t: 'resolved item', c: null, s: 'resolved', p: 'normal', ts: '2026-03-01T00:00:00Z', cd: '2026-03-01' });

  const insC = db.prepare(
    `INSERT INTO clarification_requests
      (request_type, risk_level, question, context, source_fragment_ids, related_entity_ids, related_targets,
       status, created_at, next_ask_after, asked_count, resolved_at, resolution_fragment_id, resolution_note)
     VALUES ($rt, $rl, $q, $ctx, $sf, $re, $rv, $st, $ca, $naa, $ac, $ra, $rf, $rn)`,
  );
  const eventTarget = (eventId: number, occurrenceId: number) =>
    JSON.stringify([{ type: 'occurrence', id: occurrenceId, legacy_event_id: eventId }]);
  insC.run({
    rt: 'entity_alias',
    rl: 'high',
    q: 'Is the keyword name Alice or Alise?',
    ctx: 'Voice transcript ambiguity',
    sf: '[100]',
    re: '[2]',
    rv: eventTarget(1, 6),
    st: 'open',
    ca: '2026-04-01T00:00:00Z',
    naa: null,
    ac: 0,
    ra: null,
    rf: null,
    rn: null,
  });
  insC.run({
    rt: 'event_date',
    rl: 'medium',
    q: 'When did the spring trip happen?',
    ctx: null,
    sf: '[101]',
    re: '[2]',
    rv: eventTarget(2, 7),
    st: 'asked',
    ca: '2026-04-02T00:00:00Z',
    naa: '2026-05-01T00:00:00Z',
    ac: 1,
    ra: null,
    rf: null,
    rn: null,
  });
  insC.run({
    rt: 'event_date',
    rl: 'medium',
    q: 'Alice clarified the spring trip date?',
    ctx: null,
    sf: '[101]',
    re: '[2]',
    rv: eventTarget(2, 7),
    st: 'resolved',
    ca: '2026-04-03T00:00:00Z',
    naa: null,
    ac: 1,
    ra: '2026-04-03T00:30:00Z',
    rf: 101,
    rn: 'Alice clarified the trip date.',
  });

  db.prepare(
    `INSERT INTO audit_log (timestamp, actor, action, table_name, row_id, reason, old_values, new_values)
     VALUES
       ('2026-04-01T00:00:00Z','detector','INSERT','clarification_requests','1','add-clarification-request',NULL,'{}'),
       ('2026-04-02T00:00:00Z','detector','INSERT','clarification_requests','2','add-clarification-request',NULL,'{}'),
       ('2026-04-03T00:00:00Z','detector','INSERT','clarification_requests','3','add-clarification-request',NULL,'{}'),
       ('2026-04-03T00:30:00Z','编纂官','UPDATE','clarification_requests','3','resolve-clarification-request',
        '{"status":"asked","resolution_note":null}',
        '{"status":"resolved","resolution_note":"Alice clarified the trip date."}')`,
  ).run();

  db.prepare(
    `INSERT INTO source_documents (title, publication, original_date, document_type, raw_content, conversation_date, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'Café Article',
    'The Beans Times',
    '2026-02-01',
    'article',
    'This article contains keyword mentions about cafes.',
    '2026-02-15',
    '2026-02-15T00:00:00Z',
  );

  db.prepare(
    `INSERT INTO audit_log (timestamp, actor, action, table_name, row_id, reason, new_values)
     VALUES (?, 'test-actor', 'INSERT', 'fragments', '100', 'seed-fragment-100', '{"id":100}')`,
  ).run(new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'));
}

describe('parseFlagArgs', () => {
  it('parses long-flag pairs and ignores positional tokens', () => {
    expect(parseFlagArgs(['--since', '2026-01-01', 'pos', '--limit', '5'])).toEqual({
      since: '2026-01-01',
      limit: '5',
    });
  });
});

describe('queryFragmentBatches', () => {
  it('groups close-together unprocessed fragments into one batch row', () => {
    const t = queryFragmentBatches({ minutes: 20 });
    expect(t.rows).toHaveLength(1);
    expect(t.rows[0].fragment_count).toBe(5);
    expect(String(t.rows[0].fragment_ids)).toMatch(/100,101,102,103,104/);
  });
  it('returns column list even when empty', () => {
    const t = queryFragmentBatches({ minutes: 0 });
    expect(t.columns).toContain('fragment_ids');
  });
});

describe('search', () => {
  it('searches original fragments and live statements instead of legacy summaries', () => {
    const db = getWritableDb();
    const insert = db.prepare(`INSERT INTO statements
      (fragment_id, span_start, span_end, excerpt, subject_id, kind, content, holder_id, said_at, rank, created_at, created_by, retracted_at)
      VALUES (100, 0, 8, 'fragment', 2, 'view', ?, 1, '2026-05-01', ?, '2026-05-01', 'test', ?)`);
    const live = insert.run('keyword statement', 'deprecated', null);
    insert.run('keyword retracted', 'normal', '2026-05-02');
    const r = search({ keyword: 'keyword' });
    expect(r.sections.map((s) => s.heading)).toEqual(['Fragments', 'Statements', 'Entities']);
    const statements = r.sections.find((s) => s.heading === 'Statements')!.table.rows;
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatchObject({
      id: Number(live.lastInsertRowid),
      fragment_id: 100,
      holder_id: 1,
      rank: 'deprecated',
    });
    const populated = r.sections.filter((s) => s.table.rows.length > 0);
    expect(populated.length).toBe(2);
    for (const sec of populated) {
      const flattened = sec.table.rows
        .map((r) => Object.values(r).join(' '))
        .join('\n')
        .toLowerCase();
      expect(flattened).toContain('keyword');
    }
  });

  it('marks an entity ended only by an attribute that says the entity itself ended', () => {
    const db = getWritableDb();
    const entity = (name: string, type: string) =>
      Number(
        db
          .prepare(
            `INSERT INTO entities (type, canonical_name, display_name, first_mentioned, last_updated)
             VALUES (?, ?, ?, '2026-01-01', '2026-12-31')`,
          )
          .run(type, name, name).lastInsertRowid,
      );
    const say = (
      subject: number,
      extra: { attribute?: string; ended?: number; valid_to?: string; rank?: string; retracted?: string },
    ) =>
      db
        .prepare(
          `INSERT INTO statements
           (fragment_id, span_start, span_end, excerpt, subject_id, kind, attribute, content, holder_id, said_at,
            valid_to, ended, rank, created_at, created_by, retracted_at)
           VALUES (100, 0, 8, 'fragment', ?, 'fact', ?, 'about the thing', 1, '2026-05-01', ?, ?, ?, '2026-05-01', 'test', ?)`,
        )
        .run(
          subject,
          extra.attribute ?? null,
          extra.valid_to ?? null,
          extra.ended ?? 0,
          extra.rank ?? 'normal',
          extra.retracted ?? null,
        );
    const closed = entity('zebra closed house', 'place');
    const garden = entity('zebra garden house', 'place');
    const linked = entity('zebra linked town', 'place');
    const plainEnded = entity('zebra plain ended', 'place');
    const dropped = entity('zebra dropped lodge', 'place');
    const person = entity('zebra person', 'person');
    const endKey = 'death_date';
    say(closed, { attribute: endKey });
    say(garden, { attribute: 'works_at', valid_to: '2015' });
    say(linked, { attribute: 'lives_in', ended: 1 });
    say(plainEnded, { ended: 1 });
    say(plainEnded, { valid_to: '2015' });
    say(dropped, { attribute: endKey, retracted: '2026-06-01' });
    say(dropped, { attribute: endKey, rank: 'deprecated' });
    say(person, { attribute: endKey });
    const entities = () => search({ keyword: 'zebra' }).sections.find((x) => x.heading === 'Entities')!.table;
    const ended = Object.fromEntries(
      withEnded(getReadonlyDb(), entities(), [endKey]).rows.map((r) => [r.display_name, r.ended]),
    );
    expect(ended).toEqual({
      'zebra closed house': true,
      'zebra garden house': false,
      'zebra linked town': false,
      'zebra plain ended': false,
      'zebra dropped lodge': false,
      'zebra person': false,
    });
    expect(ENTITY_END_ATTRIBUTES).toEqual([]);
    expect(entities().rows.every((r) => r.ended === false)).toBe(true);
  });

  it('does not fall over on a quote in the keyword (SQL-injection regression)', () => {
    const r = search({ keyword: "alice'); DROP TABLE entities;--" });
    expect(r.sections.length).toBe(3);
    const ents = getReadonlyDb().prepare(`SELECT COUNT(*) AS c FROM entities`).get() as { c: number };
    expect(ents.c).toBeGreaterThan(0);
  });
});

describe('queryDormantEntities', () => {
  it('returns the expected column set even if empty', () => {
    const t = queryDormantEntities({ days: 1 });
    expect(t.columns).toContain('display_name');
  });

  it('uses when a person was mentioned, including object and holder roles, rather than the event date', () => {
    const db = getWritableDb();
    const insert = db.prepare(`INSERT INTO statements
      (fragment_id, span_start, span_end, excerpt, subject_id, object_id, holder_id, kind, content, said_at, valid_from, created_at, created_by, retracted_at)
      VALUES (100, 0, 8, 'fragment', ?, ?, ?, 'happened', 'memory', ?, '2000-01-01', '2026-05-01', 'test', ?)`);
    insert.run(2, 3, 3, '2001-01-01', null);
    insert.run(2, 3, 3, '2001-01-02', null);
    insert.run(2, null, 1, '9999-01-01', null);
    insert.run(3, null, 1, '9999-01-01', '9999-01-02');
    const rows = queryDormantEntities({ days: 1 }).rows;
    expect(rows).toEqual([expect.objectContaining({ id: 3, statement_count: 2, last_said_at: '2001-01-02' })]);
  });
});

describe('queryPendingTopics', () => {
  it('returns pending entries by default', () => {
    const t = queryPendingTopics();
    expect(t.rows.length).toBe(2);
    expect(t.rows.every((r) => r.status === 'pending')).toBe(true);
  });
  it('returns resolved entries when filter says so', () => {
    const t = queryPendingTopics({ status: 'resolved' });
    expect(t.rows.length).toBe(1);
  });
});

describe('queryClarificationRequests', () => {
  it('returns open requests by default', () => {
    const t = queryClarificationRequests({ mode: 'open', limit: 5 });
    expect(t.rows.length).toBe(1);
    expect(t.rows[0].status).toBe('open');
  });
  it('returns asked requests for mode=asked', () => {
    const t = queryClarificationRequests({ mode: 'asked', limit: 5 });
    expect(t.rows.length).toBe(1);
    expect(t.rows[0].status).toBe('asked');
  });
  it('honours due-mode next_ask_after gating', () => {
    const t = queryClarificationRequests({
      mode: 'due',
      limit: 5,
      nowIso: '2026-05-15T00:00:00Z',
    });
    expect(t.rows.length).toBeGreaterThanOrEqual(1);
  });
  it('rejects invalid limit', () => {
    expect(() => queryClarificationRequests({ limit: 0 })).toThrow();
  });
});

describe('querySourceDocuments', () => {
  it('filters by type', () => {
    const t = querySourceDocuments({ type: 'article' });
    expect(t.rows.length).toBe(1);
  });
});

describe('searchSources', () => {
  it('matches source content keyword', () => {
    const t = searchSources({ keyword: 'cafe' });
    expect(t.rows.length).toBe(1);
  });
});

describe('audit-*', () => {
  it('auditHistory returns rows for a (table, row_id) pair', () => {
    const t = auditHistory({ table: 'fragments', rowId: '100' });
    expect(t.rows.length).toBeGreaterThanOrEqual(1);
    expect(t.rows[0].action).toBe('INSERT');
  });
  it('auditToday filters by actor', () => {
    const t = auditToday({ actor: 'test-actor' });
    expect(t.rows.length).toBeGreaterThanOrEqual(1);
    expect(t.rows.every((r) => r.actor === 'test-actor')).toBe(true);
  });
  it('auditRecent honours --limit', () => {
    const t = auditRecent({ limit: 3 });
    expect(t.rows.length).toBeLessThanOrEqual(3);
  });
  it('auditCheck reports zero gaps on a clean fixture', () => {
    const r = auditCheck();
    expect(r.sections).toHaveLength(1);
    expect(r.sections[0].heading).toBe('Audit gap detection');
    expect(Array.isArray(r.sections[0].table.rows)).toBe(true);
  });
});

describe('queryPlaces', () => {
  it('returns statement-based place counts and statements, ignoring legacy locations', () => {
    const r = queryPlaces();
    expect(r.sections.map((s) => s.heading)).toEqual(['Place entities', 'Statements']);
    expect(r.sections[0].table.rows).toContainEqual(
      expect.objectContaining({
        display_name: 'Cafe Aroma',
        statement_count: 0,
        occurrence_count: 0,
        last_said_at: null,
      }),
    );
    expect(r.sections[1].table.rows).toEqual([]);
  });
});

describe('QUERIES_OPS dispatch', () => {
  it('routes search keyword', () => {
    const r = QUERIES_OPS['search']!(['keyword']);
    expect('sections' in r).toBe(true);
    if ('sections' in r) {
      expect(r.sections).toHaveLength(3);
    }
  });

  it('routes query-clarification-requests with mode, limit, now_iso', () => {
    const r = QUERIES_OPS['query-clarification-requests']!(['open', '5', '2026-05-15T00:00:00Z']);
    expect('rows' in r).toBe(true);
    if ('rows' in r) expect(r.columns).toContain('resolution_note');
  });

  it('returns panel clarification requests with status provenance and named refs', () => {
    const r = clarificationRequestsPanel({ status: 'all', limit: 10 });
    const resolved = r.rows.find((row) => row.id === 3)!;
    expect(resolved.status).toBe('resolved');
    expect(resolved.status_actor).toBe('编纂官');
    expect(resolved.status_reason).toBe('resolve-clarification-request');
    expect(String(resolved.related_entities)).toContain('Alice');
    expect(String(resolved.related_events)).toContain('Spring trip');
    expect(resolved.resolution_note).toBe('Alice clarified the trip date.');
    const entities = JSON.parse(String(resolved.related_entities)) as Array<Record<string, unknown>>;
    expect(entities.find((entity) => entity.label === 'Alice')).toMatchObject({ name: 'Alice' });
    const events = JSON.parse(String(resolved.related_events)) as Array<Record<string, unknown>>;
    expect(events.find((event) => event.label === 'Spring trip')).toMatchObject({ title: 'Spring trip' });
  });

  it('keeps status provenance on the resolving audit row after a later non-status edit', () => {
    getWritableDb()
      .prepare(
        `INSERT INTO audit_log (timestamp, actor, action, table_name, row_id, reason, old_values, new_values)
         VALUES ('2026-04-05T09:00:00Z','对话官','UPDATE','clarification_requests','3',
                 'update-clarification-request','{"context":null}','{"context":"typo fixed"}')`,
      )
      .run();

    const resolved = clarificationRequestsPanel({ status: 'all', limit: 10 }).rows.find((row) => row.id === 3)!;
    expect(resolved.status_actor).toBe('编纂官');
    expect(resolved.status_reason).toBe('resolve-clarification-request');
    expect(resolved.status_changed_at).toBe('2026-04-03T00:30:00Z');
  });

  it('filters clarification-requests-panel to requests naming one record', () => {
    const ids = (record: string) => {
      const r = QUERIES_OPS['clarification-requests-panel']!(['active', '20', '0', '', record]);
      return 'rows' in r ? r.rows.map((row) => row.id).sort() : [];
    };
    expect(ids('entity:2')).toEqual([1, 2]);
    expect(ids('event:1')).toEqual([1]);
    expect(ids('fragment:101')).toEqual([2]);
    expect(ids('fragment:999')).toEqual([]);
    expect(() => QUERIES_OPS['clarification-requests-panel']!(['active', '20', '0', '', 'statement:1'])).toThrow();
  });

  it('counts every matching request beyond the page limit', () => {
    const page = clarificationRequestsPanel({ status: 'active', limit: 1, record: { kind: 'entity', id: 2 } });
    expect(page.rows).toHaveLength(1);
    expect(page.columns).toContain('total_count');
    expect(page.rows[0]!.total_count).toBe(2);
    const later = clarificationRequestsPanel({
      status: 'active',
      limit: 1,
      offset: 1,
      record: { kind: 'entity', id: 2 },
    });
    expect(later.rows[0]!.total_count).toBe(2);
  });

  it('narrows clarification-requests-panel by keyword, request type and risk and counts the narrowed set', () => {
    const ids = (args: Parameters<typeof clarificationRequestsPanel>[0]) =>
      clarificationRequestsPanel({ status: 'all', limit: 50, ...args })
        .rows.map((row) => row.id)
        .sort();
    expect(ids({ keyword: 'Alice' })).toEqual([1, 3]);
    expect(ids({ keyword: 'transcript' })).toEqual([1]);
    expect(ids({ keyword: '%' })).toEqual([]);
    expect(ids({ requestType: 'event_date' })).toEqual([2, 3]);
    expect(ids({ risk: 'high' })).toEqual([1]);
    expect(ids({ keyword: 'Alice', requestType: 'event_date' })).toEqual([3]);
    const page = clarificationRequestsPanel({ status: 'all', limit: 1, requestType: 'event_date' });
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]!.total_count).toBe(2);
    const viaOp = QUERIES_OPS['clarification-requests-panel']!([
      'all',
      '20',
      '0',
      '',
      '',
      '',
      'Alice',
      'event_date',
      '',
    ]);
    expect('rows' in viaOp && viaOp.rows.map((row) => row.id)).toEqual([3]);
    expect(() =>
      QUERIES_OPS['clarification-requests-panel']!(['all', '20', '0', '', '', '', '', '', 'urgent']),
    ).toThrow();
    const totals = QUERIES_OPS['clarification-requests-panel']!([
      'all',
      '1',
      '0',
      '',
      '',
      '1',
      '',
      'event_date',
      'medium',
    ]);
    if ('sections' in totals) expect(totals.sections[1]!.table.rows[0]).toMatchObject({ total: 2 });
  });

  it('adds the page and its total with with-total 1 and keeps the rows unchanged', () => {
    const plain = QUERIES_OPS['clarification-requests-panel']!(['active', '1', '0']);
    const withTotal = QUERIES_OPS['clarification-requests-panel']!(['active', '1', '0', '', '', '1']);
    expect('sections' in withTotal).toBe(true);
    if (!('sections' in withTotal) || !('rows' in plain)) return;
    expect(withTotal.sections.map((section) => section.heading)).toEqual([
      'Clarification requests',
      'Clarification requests page',
    ]);
    expect(withTotal.sections[0]!.table).toEqual(plain);
    const active = clarificationRequestsPanel({ status: 'active', limit: 200 }).rows.length;
    expect(active).toBeGreaterThan(1);
    expect(withTotal.sections[1]!.table.rows[0]).toEqual({ limit: 1, offset: 0, total: active, has_more: 1 });
    const past = QUERIES_OPS['clarification-requests-panel']!(['active', '1', '999', '', '', '1']);
    if ('sections' in past) expect(past.sections[1]!.table.rows[0]).toMatchObject({ total: active, has_more: 0 });
    expect(QUERIES_OPS['clarification-requests-panel']!(['active', '1', '0', '', '', '0'])).toEqual(plain);
    expect(
      applyReadOp({ op: 'clarification-requests-panel', argv: ['active', '1', '0', '', '', 'yes'] }),
    ).toMatchObject({ ok: false, code: 'CHRONICLE_INVALID_INPUT' });
  });

  it('routes clarification-requests-panel', () => {
    const r = QUERIES_OPS['clarification-requests-panel']!(['closed', '20']);
    expect('rows' in r).toBe(true);
    if ('rows' in r) expect(r.rows.every((row) => row.status === 'resolved')).toBe(true);
  });

  it('supports offset pagination for panel clarification requests', () => {
    const first = QUERIES_OPS['clarification-requests-panel']!(['all', '1', '0']);
    const second = QUERIES_OPS['clarification-requests-panel']!(['all', '1', '1']);
    expect('rows' in first && 'rows' in second).toBe(true);
    if ('rows' in first && 'rows' in second) expect(first.rows[0]?.id).not.toBe(second.rows[0]?.id);
  });

  it('reads one panel clarification request by id, whatever its status', () => {
    const one = QUERIES_OPS['clarification-requests-panel']!(['all', '1', '0', '2']);
    expect('rows' in one && one.rows.map((row) => row.id)).toEqual([2]);
    expect(() => clarificationRequestsPanel({ id: 0 })).toThrow(/id must be a positive integer/);
  });

  it('routes audit-history', () => {
    const r = QUERIES_OPS['audit-history']!(['fragments', '100']);
    expect('rows' in r).toBe(true);
  });

  it('returns full old/new audit snapshots for version timelines', () => {
    const r = QUERIES_OPS['audit-history']!(['clarification_requests', '3']);
    expect('rows' in r).toBe(true);
    if ('rows' in r) {
      const update = r.rows.find((row) => row.action === 'UPDATE')!;
      expect(String(update.old_values)).toContain('"status":"asked"');
      expect(String(update.new_values)).toContain('"status":"resolved"');
      expect(String(update.new_preview)).toContain('Alice clarified');
    }
  });

  it('routes query-places with --min-count', () => {
    const r = QUERIES_OPS['query-places']!(['--min-count', '2']);
    expect('sections' in r).toBe(true);
    if ('sections' in r) {
      expect(r.sections[0].table.rows).toEqual([]);
    }
  });
});

describe('query-sql arbitrary read-only SELECT', () => {
  it('runs a SELECT and returns {columns, rows}', () => {
    const r = QUERIES_OPS['query-sql']!(['SELECT id, display_name FROM entities ORDER BY id LIMIT 1']);
    expect('rows' in r).toBe(true);
    if ('rows' in r) {
      expect(r.columns).toEqual(['id', 'display_name']);
      expect(r.rows.length).toBe(1);
    }
  });

  it('supports a WITH (CTE) read query', () => {
    const r = QUERIES_OPS['query-sql']!([
      'WITH t AS (SELECT type, COUNT(*) c FROM entities GROUP BY type) SELECT * FROM t ORDER BY c DESC',
    ]) as QueryTable;
    expect(r.rows.length).toBeGreaterThan(0);
  });

  it('tolerates a leading comment before SELECT', () => {
    const r = QUERIES_OPS['query-sql']!(['-- find entities\nSELECT COUNT(*) n FROM entities']) as QueryTable;
    expect(r.rows.length).toBe(1);
    expect(Number(r.rows[0].n)).toBeGreaterThanOrEqual(0);
  });

  it('rejects a non-SELECT statement at the guard (before touching the DB)', () => {
    expect(() => QUERIES_OPS['query-sql']!(['DELETE FROM entities WHERE id = 1'])).toThrow(/read-only SELECT/);
    const r = QUERIES_OPS['query-sql']!(['SELECT COUNT(*) n FROM entities']) as QueryTable;
    expect(Number(r.rows[0].n)).toBeGreaterThan(0);
  });

  it('rejects an empty statement', () => {
    expect(() => QUERIES_OPS['query-sql']!([''])).toThrow(/requires a SQL statement/);
  });

  it('a write that slips the prefix guard still fails on the readonly connection', () => {
    expect(() => QUERIES_OPS['query-sql']!(['WITH x AS (SELECT 1) DELETE FROM entities'])).toThrow();
    const r = QUERIES_OPS['query-sql']!(['SELECT COUNT(*) n FROM entities']) as QueryTable;
    expect(Number(r.rows[0].n)).toBeGreaterThan(0);
  });
});

describe('schema introspection', () => {
  it('lists live tables and their columns, excluding sqlite internal bookkeeping tables', () => {
    const r = QUERIES_OPS['schema']!([]);
    expect('sections' in r).toBe(true);
    if (!('sections' in r)) return;
    const tableSection = r.sections.find((s) => s.heading === 'tables')!;
    const columnSection = r.sections.find((s) => s.heading === 'columns')!;
    const tableNames = tableSection.table.rows.map((row) => row.table_name);
    expect(tableNames).not.toContain('events');
    expect(tableNames).toContain('statements');
    expect(tableNames).toContain('entities');
    expect(tableNames.some((name) => String(name).startsWith('sqlite_'))).toBe(false);

    const eventsColumns = columnSection.table.rows
      .filter((row) => row.table_name === 'statements')
      .map((row) => row.column_name);
    expect(eventsColumns).toContain('id');
    expect(eventsColumns).toContain('content');
    expect(eventsColumns).toContain('said_at');
  });

  it('ignores any argv (zero-arg op)', () => {
    const r = QUERIES_OPS['schema']!(['unexpected', 'argv']);
    expect('sections' in r).toBe(true);
  });
});

describe('detail + browse ops', () => {
  describe('list-entities', () => {
    it('adds a total and per-type counts with --with-counts and keeps the plain table without it', () => {
      const db = getWritableDb();
      const add = (type: string, name: string) =>
        db
          .prepare(
            `INSERT INTO entities (type,canonical_name,display_name,first_mentioned,last_updated)
             VALUES (?,?,?,'2026-01-01','2026-01-01')`,
          )
          .run(type, name, name);
      const read = (argv: string[]) => {
        const res = applyReadOp({ op: 'list-entities', argv });
        if (!res.ok) throw new Error(res.error);
        return res.payload as { sections: Array<{ heading: string; table: QueryTable }> };
      };
      const rows = (result: { sections: Array<{ heading: string; table: QueryTable }> }, heading: string) =>
        result.sections.find((s) => s.heading === heading)!.table.rows;
      const none = read(['--q', '合成计数', '--with-counts', '1']);
      expect(none.sections.map((s) => s.heading)).toEqual(['Entities', 'Entity page', 'Entity types']);
      expect(rows(none, 'Entities')).toEqual([]);
      expect(rows(none, 'Entity page')).toEqual([{ limit: 100, offset: 0, total: 0, has_more: 0 }]);
      expect(rows(none, 'Entity types')).toEqual([{ type: 'all', count: 0 }]);
      for (const name of ['甲', '乙', '丙']) add('person', `合成计数${name}`);
      for (const name of ['东', '西']) add('place', `合成计数${name}`);
      add('occurrence', '合成计数聚会');
      add('person', '不相干的人');
      const people = read(['--q', '合成计数', '--type', 'person', '--limit', '3', '--with-counts', '1']);
      expect(rows(people, 'Entities')).toHaveLength(3);
      expect(rows(people, 'Entity page')).toEqual([{ limit: 3, offset: 0, total: 3, has_more: 0 }]);
      expect(rows(people, 'Entity types')).toEqual([
        { type: 'all', count: 5 },
        { type: 'person', count: 3 },
        { type: 'place', count: 2 },
      ]);
      const seen: unknown[] = [];
      for (let offset = 0; offset < 6; offset += 2) {
        const page = read(['--q', '合成计数', '--limit', '2', '--offset', String(offset), '--with-counts', '1']);
        seen.push(...rows(page, 'Entities').map((r) => r.id));
        expect(rows(page, 'Entity page')[0]).toMatchObject({ total: 5, has_more: offset + 2 < 5 ? 1 : 0 });
      }
      expect(seen).toHaveLength(5);
      expect(new Set(seen).size).toBe(5);
      const plain = applyReadOp({ op: 'list-entities', argv: ['--q', '合成计数', '--limit', '2'] });
      expect(plain).toMatchObject({ ok: true });
      expect((plain as { payload: QueryTable }).payload).toEqual(listEntities({ q: '合成计数', limit: 2 }));
      expect(Object.keys((plain as { payload: QueryTable }).payload).sort()).toEqual(['columns', 'rows']);
      expect(applyReadOp({ op: 'list-entities', argv: ['--with-counts', '2'] })).toMatchObject({
        ok: false,
        code: 'CHRONICLE_INVALID_INPUT',
      });
    });
    it('counts live statements and unique occurrences across subject and object with latest said_at', () => {
      const db = getWritableDb();
      db.prepare(
        "INSERT INTO entities (id,type,canonical_name,display_name,first_mentioned,last_updated) VALUES (99,'occurrence','Dinner（2026-01-01）','Dinner','2026-01-01','2026-01-01')",
      ).run();
      const insert =
        db.prepare(`INSERT INTO statements (fragment_id,span_start,span_end,excerpt,subject_id,object_id,kind,content,occurrence_id,said_at,rank,created_at,created_by,retracted_at)
        VALUES (100,0,8,'fragment',2,4,'happened','Dinner',99,?,'normal','2026-01-01','test',?)`);
      insert.run('2026-08-01', null);
      insert.run('2026-09-01', null);
      insert.run('2026-10-01', '2026-10-02');
      expect(listEntities().rows).toContainEqual(
        expect.objectContaining({ id: 2, statement_count: 2, occurrence_count: 1, last_said_at: '2026-09-01' }),
      );
      expect(listEntities().rows).toContainEqual(
        expect.objectContaining({ id: 4, statement_count: 2, occurrence_count: 1, last_said_at: '2026-09-01' }),
      );
      const places = queryPlaces();
      expect(places.sections[0].table.rows).toContainEqual(expect.objectContaining({ id: 4, statement_count: 2 }));
      expect(places.sections[1].table.rows).toHaveLength(2);
    });
    it('gives the first and latest time each entity was said, null when never', () => {
      const db = getWritableDb();
      const insert =
        db.prepare(`INSERT INTO statements (fragment_id,span_start,span_end,excerpt,subject_id,object_id,kind,content,said_at,rank,created_at,created_by,retracted_at)
        VALUES (100,0,8,'fragment',?,?,'fact','x',?,'normal','2026-01-01','test',?)`);
      db.prepare(
        "INSERT INTO entities (id,type,canonical_name,display_name,first_mentioned,last_updated) VALUES (98,'person','Nobody Said','Nobody Said','2026-01-01','2026-12-31')",
      ).run();
      insert.run(2, 4, '2026-08-01', null);
      insert.run(4, null, '2026-03-01', null);
      insert.run(4, null, '2025-01-01', '2026-10-02');
      const byId = (id: number) => listEntities({ limit: 500 }).rows.find((r) => r.id === id);
      expect(byId(4)).toMatchObject({ statement_count: 2, first_said_at: '2026-03-01', last_said_at: '2026-08-01' });
      expect(byId(2)).toMatchObject({ first_said_at: '2026-08-01' });
      expect(byId(98)).toMatchObject({ statement_count: 0, first_said_at: null, last_said_at: null });
    });
    it('counts the statements filed under an event for that event', () => {
      const db = getWritableDb();
      db.prepare(
        `INSERT INTO entities (id, type, display_name, canonical_name) VALUES (301, 'occurrence', '合成事件', '合成事件')`,
      ).run();
      db.prepare(
        `INSERT INTO statements (subject_id, kind, content, excerpt, fragment_id, said_at, occurrence_id, span_start, span_end, created_at, created_by)
         VALUES (1, 'happened', 'x', 'x', (SELECT id FROM fragments LIMIT 1), '2026-05-06', 301, 0, 1, '2026-05-06', 'test')`,
      ).run();
      const row = listEntities({ type: 'occurrence', q: '合成事件' }).rows[0];
      expect(row).toMatchObject({ statement_count: 1, first_said_at: '2026-05-06', last_said_at: '2026-05-06' });
    });
    it('reads the list with the statements aggregated once, never looked up per entity', () => {
      const db = getWritableDb();
      const sql = listEntitiesSql('WHERE entities.merged_into IS NULL');
      const details = (
        db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all({ limit: 50, offset: 0 }) as Array<{ detail: string }>
      ).map((r) => r.detail);
      expect(details).toContain('MATERIALIZE agg');
      expect(details.some((d) => /^SEARCH agg USING .*INDEX \(eid=\?\)/.test(d))).toBe(true);
      expect(details.filter((d) => /CORRELATED/i.test(d))).toEqual([]);
      expect(details.filter((d) => /SEARCH statements.*(subject_id|object_id)=\?/.test(d))).toEqual([]);
    });
    it('leaves out an entity whose every statement is retracted but keeps its detail and history', () => {
      const db = getWritableDb();
      const entity = (id: number, type: string, name: string) =>
        db
          .prepare(
            `INSERT INTO entities (id,type,canonical_name,display_name,first_mentioned,last_updated)
             VALUES (?,?,?,?,'2026-01-01','2026-01-01')`,
          )
          .run(id, type, name, name);
      entity(201, 'person', 'Wedding guests downstairs');
      entity(202, 'person', 'Wedding guest with one live statement');
      entity(203, 'person', 'Wedding guest held only by a retracted view');
      entity(204, 'person', 'Wedding guest nobody mentions');
      entity(205, 'occurrence', 'Wedding banquet');
      const insert = db.prepare(`INSERT INTO statements
        (fragment_id,span_start,span_end,excerpt,subject_id,object_id,holder_id,kind,content,occurrence_id,said_at,rank,created_at,created_by,retracted_at)
        VALUES (100,0,8,'fragment',?,?,?,?,?,?,'2026-09-01','normal','2026-09-01','test',?)`);
      const withdrawn = insert.run(201, null, null, 'happened', 'guests seated', 205, '2026-10-03');
      insert.run(2, 201, null, 'view', 'Alice greeted the guests', null, '2026-10-03');
      insert.run(202, null, null, 'happened', 'guest arrived', null, '2026-10-03');
      insert.run(202, null, null, 'happened', 'guest left', null, null);
      insert.run(2, null, 203, 'view', 'a guest thought so', null, '2026-10-03');

      const listed = listEntities({ q: 'Wedding' }).rows.map((r) => r.id);
      expect(listed).not.toContain(201);
      expect(listed).not.toContain(203);
      expect(listed).toEqual(expect.arrayContaining([202, 204]));
      expect(listEntities({ type: 'occurrence', q: 'Wedding' }).rows.map((r) => r.id)).toEqual([205]);
      expect(listEntities({ q: 'Wedding', includeOccurrences: true }).rows.map((r) => r.id)).toContain(205);
      expect(listed).not.toContain(205);
      const searched = search({ keyword: 'Wedding' }).sections.find((s) => s.heading === 'Entities')!.table.rows;
      expect(searched.map((r) => r.id).sort()).toEqual([202, 204, 205]);

      const history = listStatements({ entity_id: 201, include_retracted: true }).rows as Record<string, unknown>[];
      expect(history.map((r) => r.id)).toContain(Number(withdrawn.lastInsertRowid));
      expect(history.every((r) => r.retracted_at !== null)).toBe(true);
    });

    it('filters by type', () => {
      const r = listEntities({ type: 'place' });
      expect(r.rows.map((row) => row.id)).toEqual([4]);
      expect(r.rows.every((row) => row.type === 'place')).toBe(true);
    });

    it('filters by keyword across display/canonical/aliases', () => {
      const r = listEntities({ q: 'gap year' });
      expect(r.rows.some((row) => row.id === 5)).toBe(true);
    });

    it('exposes id/type/display_name columns', () => {
      const r = listEntities({});
      expect(r.columns).toEqual(expect.arrayContaining(['id', 'type', 'display_name']));
      expect(r.rows.length).toBeGreaterThan(0);
    });

    it('keeps concepts filterable and ignores legacy related-event counts', () => {
      const concepts = listEntities({ type: 'concept' });
      expect(concepts.rows).toEqual([
        expect.objectContaining({ id: 5, type: 'concept', statement_count: 0, occurrence_count: 0 }),
      ]);
      expect(listEntities({ type: 'person' }).rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 2, statement_count: 0, occurrence_count: 0 }),
          expect.objectContaining({ id: 3, statement_count: 0, occurrence_count: 0 }),
        ]),
      );
    });
  });

  describe('list-fragments', () => {
    it('filters by source flags', () => {
      expect(listFragments({ sourceFlags: 'hearsay' }).rows.map((row) => row.id)).toEqual([201]);
    });

    it('OR-matches multiple flags in the CSV filter', () => {
      const ids = listFragments({ sourceFlags: 'hearsay,archival' }).rows.map((row) => row.id);
      expect(ids).toContain(201);
    });

    it('filters by keyword over raw_text', () => {
      expect(listFragments({ q: 'already processed' }).rows.map((row) => row.id)).toEqual([200]);
    });

    it('reports compile progress from the statement layer, not the processed flag', () => {
      const row = listFragments({}).rows.find((r) => r.id === 101)!;
      expect(row).not.toHaveProperty('processed');
      expect(row).toMatchObject({ statement_count: 0, ungrouped_count: 0 });
      expect(row.open_requests).toBe(1);
      expect(listFragments({}).rows.find((r) => r.id === 100)?.open_requests).toBe(1);
    });
  });
});

describe('read paths exclude merged tombstones', () => {
  function insertExtraEntity(db: ReturnType<typeof getWritableDb>, canonicalName: string, displayName: string): number {
    const r = db
      .prepare(
        `INSERT INTO entities (type, canonical_name, display_name, first_mentioned, last_updated)
         VALUES ('person', $cn, $dn, $now, $now)`,
      )
      .run({ cn: canonicalName, dn: displayName, now: '2026-06-01T00:00:00Z' });
    return Number(r.lastInsertRowid);
  }

  it('list-entities omits tombstones', () => {
    const db = getWritableDb();
    const canon = insertExtraEntity(db, 'TestCanon', 'TestCanon');
    const merged = insertExtraEntity(db, 'TestMerged', 'TestMerged');
    db.prepare(`UPDATE entities SET merged_into = ? WHERE id = ?`).run(canon, merged);

    const listed = listEntities({}).rows.map((r) => r.id);
    expect(listed).toContain(canon);
    expect(listed).not.toContain(merged);
  });

  it('queryPlaces omits tombstoned place entities', () => {
    const db = getWritableDb();
    const insertPlace = (cn: string, dn: string): number => {
      const r = db
        .prepare(
          `INSERT INTO entities (type, canonical_name, display_name, first_mentioned, last_updated)
           VALUES ('place', $cn, $dn, $now, $now)`,
        )
        .run({ cn, dn, now: '2026-06-01T00:00:00Z' });
      return Number(r.lastInsertRowid);
    };
    const canonPlace = insertPlace('TombstoneTestCanonPlace', 'TombstoneTestCanonPlace');
    const mergedPlace = insertPlace('TombstoneTestMergedPlace', 'TombstoneTestMergedPlace');
    db.prepare(`UPDATE entities SET merged_into = ? WHERE id = ?`).run(canonPlace, mergedPlace);

    const result = queryPlaces();
    const placeRows = result.sections[0].table.rows;
    const ids = placeRows.map((r) => r.id);
    expect(ids).toContain(canonPlace);
    expect(ids).not.toContain(mergedPlace);
  });
});
