import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { clarificationCategory, clarificationLean, clarificationList } from './clarification-list.js';
import { getWritableDb } from './connection.js';
import { addStatements } from './statements.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';

let testDir: string;
beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('clarification-list-'));
});
afterEach(() => teardownChronicleTestDb(testDir));

const db = () => getWritableDb();
const NOW = '2000-02-01T00:00:00.000Z';

function fragment(text = '示例甲说示例乙下个月搬去杭州。'): number {
  return Number(
    db()
      .prepare(
        `INSERT INTO fragments (raw_text, conversation_date, created_at) VALUES (?, '2000-01-03', '2000-01-03T00:00:00Z')`,
      )
      .run(text).lastInsertRowid,
  );
}
function entity(name: string, type = 'person'): number {
  return Number(
    db()
      .prepare(
        `INSERT INTO entities (type, canonical_name, display_name, first_mentioned, last_updated) VALUES (?, ?, ?, '2000-01-03', '2000-01-03')`,
      )
      .run(type, name, name).lastInsertRowid,
  );
}
let day = 0;
function request(fields: {
  type: string;
  status?: string;
  question?: string;
  context?: unknown;
  entities?: number[];
  fragments?: number[];
  nextAskAfter?: string | null;
  note?: unknown;
  asked?: number;
}): number {
  day += 1;
  return Number(
    db()
      .prepare(
        `INSERT INTO clarification_requests
           (request_type, risk_level, status, question, context, source_fragment_ids, related_entity_ids,
            created_at, next_ask_after, asked_count, resolution_note)
         VALUES (?, 'medium', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        fields.type,
        fields.status ?? 'open',
        fields.question ?? `整句问题 ${day}`,
        fields.context === undefined ? null : JSON.stringify(fields.context),
        JSON.stringify(fields.fragments ?? []),
        JSON.stringify(fields.entities ?? []),
        `2000-01-${String(day).padStart(2, '0')}T00:00:00Z`,
        fields.nextAskAfter ?? null,
        fields.asked ?? 0,
        fields.note === undefined ? null : JSON.stringify(fields.note),
      ).lastInsertRowid,
  );
}

describe('clarification list segments', () => {
  it('counts and lists only requests naming the filtered record', () => {
    const a = entity('示例甲');
    const b = entity('示例乙');
    const mine = request({ type: 'person_name', entities: [a] });
    request({ type: 'person_name', entities: [b] });
    const list = clarificationList({ segment: 'decide', now: NOW, record: { kind: 'entity', id: a } }, db());
    expect(list.counts.decide).toBe(1);
    expect(list.groups.flatMap((g) => g.rows.map((r) => r.id))).toEqual([mine]);
  });
});

describe('clarification categories', () => {
  const category = (requestType: string, context: Record<string, unknown> = {}, aboutGroup = false) =>
    clarificationCategory({ requestType, context, aboutGroup });

  it('separates who said it from a statement the source does not support by either model verdict', () => {
    expect(category('correction_target', { first_category: 'wrong_holder', review_verdict: 'wrong_holder' })).toBe(
      'wrong_holder',
    );
    expect(category('correction_target', { first_category: 'wrong_holder', review_verdict: 'clean' })).toBe(
      'wrong_holder',
    );
    expect(category('correction_target', { first_category: 'unsupported', review_verdict: 'wrong_holder' })).toBe(
      'wrong_holder',
    );
    expect(category('correction_target', { first_category: 'unsupported', review_verdict: 'clean' })).toBe(
      'unsupported',
    );
    expect(category('correction_target')).toBe('unsupported');
  });

  it('maps every request type to a user category, unknown types to other', () => {
    expect(category('person_name', {}, true)).toBe('group');
    expect(category('person_name')).toBe('who');
    expect(category('entity_merge')).toBe('same_person');
    expect(category('person_merge')).toBe('same_person');
    expect(category('relation_conflict')).toBe('relation');
    expect(category('date_conflict')).toBe('date');
    expect(category('narrative_conflict')).toBe('contradiction');
    expect(category('ownership_conflict')).toBe('contradiction');
    expect(category('organization_identity')).toBe('contradiction');
    expect(category('source_flag_reclassify')).toBe('wrong_holder');
    expect(category('person_gender')).toBe('other');
    expect(category('person_relation')).toBe('other');
    expect(category('something_new')).toBe('other');
  });

  it('puts a person-name request about one group, or naming a group in its context, under who is in the group', () => {
    const group = entity('示例家的人', 'group');
    const person = entity('示例丁');
    request({ type: 'person_name', entities: [group, person] });
    request({ type: 'person_name', context: { group_id: String(group) } });
    request({ type: 'person_name', entities: [person] });
    const list = clarificationList({ segment: 'decide', now: NOW, limit: 10 }, db());
    const byCategory = Object.fromEntries(list.groups.map((g) => [g.category, g.total]));
    expect(byCategory).toEqual({ group: 2, who: 1 });
    expect(list.groups[0]!.rows.map((r) => r.title)).toEqual([
      { kind: 'text', text: '示例家的人' },
      { kind: 'text', text: '示例家的人' },
    ]);
    expect(list.groups[1]!.rows[0]!.title).toEqual({ kind: 'text', text: '示例丁' });
  });
});

describe('clarification rows', () => {
  it('titles a statement request by the live statement and falls back to the question', () => {
    const f = fragment();
    const a = entity('示例甲');
    const [sid] = addStatements(
      [
        {
          fragment_id: f,
          excerpt: '下个月搬去杭州',
          subject_id: a,
          kind: 'fact',
          content: '示例甲下个月搬去杭州。',
          holder_id: 1,
        },
      ],
      null,
      'test',
    ).ids;
    request({ type: 'correction_target', context: { statement_id: sid } });
    request({ type: 'date_conflict', question: '哪个日期对？' });
    const list = clarificationList({ segment: 'decide', now: NOW, limit: 10 }, db());
    const titles = Object.fromEntries(list.groups.map((g) => [g.category, g.rows[0]!.title]));
    expect(titles.unsupported).toEqual({ kind: 'text', text: '示例甲下个月搬去杭州。' });
    expect(titles.date).toEqual({ kind: 'question', text: '哪个日期对？' });
  });

  it('titles two-sided requests by both names', () => {
    const a = entity('示例甲');
    const b = entity('示例甲甲');
    const x = entity('搬家', 'occurrence');
    const y = entity('入学', 'occurrence');
    request({ type: 'entity_merge', entities: [a, b] });
    request({ type: 'relation_conflict', entities: [x, y] });
    const list = clarificationList({ segment: 'decide', now: NOW }, db());
    const titles = Object.fromEntries(list.groups.map((g) => [g.category, g.rows[0]!.title]));
    expect(titles.same_person).toEqual({ kind: 'pair', names: ['示例甲', '示例甲甲'] });
    expect(titles.relation).toEqual({ kind: 'pair', names: ['搬家', '入学'] });
  });

  it('writes only known facts under the title', () => {
    expect(
      clarificationLean({ context: null, resolution_note: JSON.stringify({ kind: 'panel-answer', text: ' 示例丙 ' }) }),
    ).toEqual({
      kind: 'answered',
      text: '示例丙',
    });
    expect(
      clarificationLean({
        context: JSON.stringify({ first_category: 'unsupported', review_verdict: 'unsupported' }),
        resolution_note: null,
      }),
    ).toEqual({ kind: 'models-agree', verdict: 'unsupported' });
    expect(
      clarificationLean({
        context: JSON.stringify({ first_category: 'wrong_holder', review_verdict: 'clean' }),
        resolution_note: null,
      }),
    ).toEqual({ kind: 'models-disagree', first: 'wrong_holder', review: 'clean' });
    expect(
      clarificationLean({ context: JSON.stringify({ evidence: '原文没有名字' }), resolution_note: '用户说不认识' }),
    ).toBeNull();
  });

  it('orders groups by size with other last, and pages one group', () => {
    for (let i = 0; i < 4; i += 1) request({ type: 'person_name' });
    request({ type: 'date_conflict' });
    request({ type: 'person_gender' });
    request({ type: 'person_gender' });
    const list = clarificationList({ segment: 'decide', now: NOW }, db());
    expect(list.groups.map((g) => [g.category, g.total, g.rows.length])).toEqual([
      ['who', 4, 3],
      ['date', 1, 1],
      ['other', 2, 2],
    ]);
    const page = clarificationList({ segment: 'decide', now: NOW, category: 'who', limit: 3, offset: 3 }, db());
    expect(page.groups).toHaveLength(1);
    expect(page.groups[0]).toMatchObject({ category: 'who', total: 4, offset: 3 });
    expect(page.groups[0]!.rows).toHaveLength(1);
  });
});
