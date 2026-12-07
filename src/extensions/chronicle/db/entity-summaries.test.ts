import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getReadonlyDb, getWritableDb } from './connection.js';
import { applyReadOp, applyWriteOp } from './dispatch.js';
import {
  ENTITY_SUMMARY_DUE_SQL,
  queryEntitySummaryDue,
  readEntitySummary,
  requestEntitySummary,
  setEntitySummary,
  SUMMARY_MIN_NEW,
  SUMMARY_MIN_STATEMENTS,
} from './entity-summaries.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';
import { viewProfile } from './views.js';
import { authorizeContainerWrite } from './access-policy.js';

let dir: string;
let person: number;
let other: number;
let fragment: number;

beforeEach(() => {
  dir = setupChronicleTestDb('entity-summaries-').testDir;
  const db = getWritableDb();
  const entity = (name: string, type = 'person') =>
    Number(
      db
        .prepare(
          `INSERT INTO entities (type, canonical_name, display_name, first_mentioned, last_updated)
           VALUES (?, ?, ?, '2026-01-01', '2026-01-01')`,
        )
        .run(type, name, name).lastInsertRowid,
    );
  person = entity('示例甲');
  other = entity('示例乙');
  fragment = Number(
    db
      .prepare(
        `INSERT INTO fragments (raw_text, conversation_date, created_at, source_message_ids, is_self)
         VALUES ('合成原话', '2026-09-01', '2026-10-01T00:00:00Z', '["m1"]', 1)`,
      )
      .run().lastInsertRowid,
  );
});

afterEach(() => teardownChronicleTestDb(dir));

function statements(subject: number, n: number, retractedAt: string | null = null): number[] {
  const insert = getWritableDb().prepare(
    `INSERT INTO statements (fragment_id, span_start, span_end, excerpt, subject_id, kind, content, holder_id, said_at,
       rank, created_at, created_by, retracted_at)
     VALUES (?, 0, 4, '合成', ?, 'fact', ?, 1, '2026-09-01', 'normal', '2026-10-01', 'test', ?)`,
  );
  return Array.from({ length: n }, (_, i) =>
    Number(insert.run(fragment, subject, `内容${i}`, retractedAt).lastInsertRowid),
  );
}

const at = (iso: string) => new Date(iso);
const due = (now = new Date()) => queryEntitySummaryDue([], now).rows;

describe('which entities get a summary', () => {
  it('lists an entity only once it has enough live statements, ignoring withdrawn ones', () => {
    statements(person, SUMMARY_MIN_STATEMENTS - 1);
    statements(person, 5, '2026-10-02');
    expect(due()).toEqual([]);
    statements(person, 1);
    expect(due()).toEqual([
      expect.objectContaining({ entity_id: person, statement_count: SUMMARY_MIN_STATEMENTS, reason: 'new' }),
    ]);
  });

  it('counts a statement that names the entity as object, and never lists an occurrence or a merged entity', () => {
    const db = getWritableDb();
    const ids = statements(other, SUMMARY_MIN_STATEMENTS);
    db.prepare(`UPDATE statements SET object_id = ? WHERE id IN (${ids.join(',')})`).run(person);
    expect(
      due()
        .map((r) => r.entity_id)
        .sort(),
    ).toEqual([person, other].sort());
    db.prepare('UPDATE entities SET merged_into = ? WHERE id = ?').run(other, person);
    expect(due().map((r) => r.entity_id)).toEqual([other]);
    db.prepare("UPDATE entities SET type = 'occurrence' WHERE id = ?").run(other);
    expect(due()).toEqual([]);
  });

  it('lists with the shipped SQL aggregating statements once, never looking them up per entity', () => {
    const plan = (
      getReadonlyDb()
        .prepare(`EXPLAIN QUERY PLAN ${ENTITY_SUMMARY_DUE_SQL}`)
        .all({ min: SUMMARY_MIN_STATEMENTS, new: SUMMARY_MIN_NEW, cutoff: '2026-11-01T00:00:00Z', limit: 3 }) as Array<{
        detail: string;
      }>
    ).map((r) => r.detail);
    expect(plan.filter((d) => /CORRELATED/i.test(d))).toEqual([]);
    expect(plan.some((d) => /^(MATERIALIZE|CO-ROUTINE) agg$/.test(d))).toBe(true);
    expect(plan.some((d) => /^SEARCH e USING .*INDEX/.test(d) || /^SEARCH entities USING .*INDEX/.test(d))).toBe(true);
    expect(plan.filter((d) => /SEARCH statements.*(subject_id|object_id)=\?/.test(d))).toEqual([]);
    expect(plan.some((d) => /^SEARCH s USING INTEGER PRIMARY KEY/.test(d))).toBe(true);
    expect(plan.some((d) => /^SEARCH agg USING .*\(eid=\?\)/.test(d))).toBe(true);
  });
});

describe('writing and rewriting a summary', () => {
  const write = (entity: number, ids: number[], now = new Date(), text = '示例甲是示例乙的同事。') =>
    setEntitySummary([String(entity), text, JSON.stringify(ids), 'session-1', 'codex/gpt-test'], '编纂官', now);

  it('stores the text, time, model and how many statements it rests on', () => {
    const ids = statements(person, SUMMARY_MIN_STATEMENTS);
    write(person, ids.slice(0, 3));
    expect(readEntitySummary(getReadonlyDb(), person)).toMatchObject({
      text: '示例甲是示例乙的同事。',
      model: 'codex/gpt-test',
      based_on_count: SUMMARY_MIN_STATEMENTS,
      statement_ids: ids.slice(0, 3),
      regenerating: false,
    });
    const log = getReadonlyDb()
      .prepare("SELECT actor, table_name FROM audit_log WHERE table_name = 'entity_summaries'")
      .all();
    expect(log).toEqual([{ actor: '编纂官', table_name: 'entity_summaries' }]);
    expect(due()).toEqual([]);
  });

  it('refuses an entity with too little material, an empty or long text, and statements that are not its own', () => {
    const few = statements(person, SUMMARY_MIN_STATEMENTS - 1);
    expect(() => write(person, few.slice(0, 1))).toThrow(/SUMMARY_NOT_DUE/);
    const ids = statements(person, 1).concat(few);
    const foreign = statements(other, 1);
    const withdrawn = statements(person, 1, '2026-10-02');
    expect(() => write(person, [...ids.slice(0, 2), ...foreign])).toThrow(/live statements about entity/);
    expect(() => write(person, withdrawn)).toThrow(/live statements about entity/);
    expect(() => write(person, [])).toThrow(/statement_ids/);
    expect(() => write(person, ids.slice(0, 2), new Date(), '  ')).toThrow(/summary is required/);
    expect(() => write(person, ids.slice(0, 2), new Date(), '长'.repeat(801))).toThrow(/longer than/);
    expect(readEntitySummary(getReadonlyDb(), person)).toBeNull();
  });

  it('is due again only after five new statements and a day', () => {
    const ids = statements(person, SUMMARY_MIN_STATEMENTS);
    const t0 = at('2026-11-01T00:00:00Z');
    write(person, ids.slice(0, 2), t0);
    getWritableDb().prepare("UPDATE entity_summaries SET generated_at = '2026-11-01T00:00:00Z'").run();
    const more = statements(person, SUMMARY_MIN_NEW - 1);
    expect(due(at('2026-11-03T00:00:00Z'))).toEqual([]);
    expect(() => write(person, ids.slice(0, 2), at('2026-11-03T00:00:00Z'))).toThrow(/new statements/);
    statements(person, 1);
    expect(due(at('2026-11-01T12:00:00Z'))).toEqual([]);
    expect(() => write(person, ids.slice(0, 2), at('2026-11-01T12:00:00Z'))).toThrow(/once a day/);
    expect(due(at('2026-11-02T00:00:00Z'))).toEqual([
      expect.objectContaining({
        entity_id: person,
        reason: 'grown',
        statement_count: SUMMARY_MIN_STATEMENTS + SUMMARY_MIN_NEW,
      }),
    ]);
    write(person, [...ids.slice(0, 2), ...more.slice(0, 1)], at('2026-11-02T00:00:00Z'));
    expect(readEntitySummary(getReadonlyDb(), person)?.based_on_count).toBe(SUMMARY_MIN_STATEMENTS + SUMMARY_MIN_NEW);
  });

  it('puts an asked-for rewrite first and lets it through the daily limit and the count', () => {
    const ids = statements(person, SUMMARY_MIN_STATEMENTS);
    write(person, ids.slice(0, 2));
    expect(() => requestEntitySummary([String(other)], 'panel:u')).toThrow(/no summary to regenerate/);
    requestEntitySummary([String(person)], 'panel:u');
    expect(readEntitySummary(getReadonlyDb(), person)?.regenerating).toBe(true);
    expect(due()).toEqual([expect.objectContaining({ entity_id: person, reason: 'requested' })]);
    write(person, ids.slice(0, 2));
    expect(readEntitySummary(getReadonlyDb(), person)?.regenerating).toBe(false);
    expect(due()).toEqual([]);
  });
});

describe('through the op registry', () => {
  it('takes named fields, lets only the compiler write, and keeps the request host-only', () => {
    const ids = statements(person, SUMMARY_MIN_STATEMENTS);
    expect(
      authorizeContainerWrite({ op: 'set-entity-summary', agentGroupId: 'chronicle_compiler', route: 'bridge' }),
    ).toEqual({ ok: true });
    for (const group of ['chronicle_agent', 'chronicle_auditor', 'chronicle_web_agent'])
      expect(authorizeContainerWrite({ op: 'set-entity-summary', agentGroupId: group, route: 'bridge' }).ok).toBe(
        false,
      );
    expect(
      authorizeContainerWrite({ op: 'request-entity-summary', agentGroupId: 'chronicle_compiler', route: 'bridge' }).ok,
    ).toBe(false);
    const result = applyWriteOp({
      op: 'set-entity-summary',
      argv: [],
      fields: { entity_id: person, summary: '示例甲有二十条记录。', statement_ids: ids.slice(0, 2) },
      actor: '编纂官',
    });
    expect(result).toMatchObject({ ok: true });
    expect(applyReadOp({ op: 'query-entity-summary-due', argv: [] })).toMatchObject({ ok: true });
    const forged = applyWriteOp({
      op: 'set-entity-summary',
      argv: [],
      fields: { entity_id: person, summary: 'x', statement_ids: ids.slice(0, 1), model: 'forged' },
      actor: '编纂官',
    });
    expect(forged).toMatchObject({ ok: false, code: 'CHRONICLE_INVALID_INPUT' });
  });

  it('shows the summary on the profile, and none for a past day', () => {
    const ids = statements(person, SUMMARY_MIN_STATEMENTS);
    expect(viewProfile({ entity_id: person }).summary).toBeNull();
    setEntitySummary(
      [String(person), '示例甲有二十条记录。', JSON.stringify(ids.slice(0, 2)), '', 'codex/m'],
      '编纂官',
    );
    expect(viewProfile({ entity_id: person }).summary).toMatchObject({
      text: '示例甲有二十条记录。',
      based_on_count: SUMMARY_MIN_STATEMENTS,
    });
    expect(viewProfile({ entity_id: person, as_of: '2026-09-30' }).summary).toBeNull();
  });
});
