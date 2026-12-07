import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ChronicleCheckViewBlock } from '../../../shared/contracts/shared/chronicle-wire.js';
import {
  answerCheckIssue,
  answerRevision,
  applyCheckAnswerSchema,
  applyCheckAnswerDraft,
  CHECK_ANSWER_OPS,
  requestAnswers,
  requestRow,
  undoCheckAnswer,
} from './check-answers.js';
import { templateView } from './check-template-view.js';
import { proposeCheckView } from './check-views.js';
import { CONTAINER_WRITE_GRANTS, HOST_ONLY_CHRONICLE_WRITE_OPS } from './access-policy.js';
import { getWritableDb } from './connection.js';
import { addStatements } from './statements.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';
import { addClarificationRequest } from './writes-topics.js';

let testDir: string;
beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('check-answers-'));
});
afterEach(() => teardownChronicleTestDb(testDir));

const db = () => getWritableDb();
const TEXT = '示例甲上周把读书会挪到了图书馆二楼。那本旧地图册是他借给我的。';
let op = 0;
const opId = () => `op-test-${String(++op).padStart(4, '0')}`;

function fragment(text = TEXT): number {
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
let n = 0;
function statementRequest() {
  const f = fragment();
  const a = entity(`示例甲${++n}`);
  const child = entity(`示例乙${n}`);
  const [sid] = addStatements(
    [
      {
        fragment_id: f,
        excerpt: '那本旧地图册是他借给我的',
        subject_id: child,
        kind: 'fact',
        content: '示例乙借给用户一本旧地图册。',
        holder_id: 1,
      },
    ],
    null,
    'test',
  ).ids;
  const id = addClarificationRequest(
    {
      requestType: 'correction_target',
      riskLevel: 'medium',
      question: '这条陈述可能有误',
      context: JSON.stringify({ statement_id: sid }),
      sourceFragmentIds: JSON.stringify([f]),
      relatedEntityIds: JSON.stringify([a, child]),
    },
    'auditor',
  ).id;
  return { id, sid: sid!, f, a, child };
}
function pairRequest() {
  const a = entity('示例丙');
  const b = entity('示例丁');
  const f = fragment('示例丙是男的。示例丁是女的。');
  addStatements(
    [
      {
        fragment_id: f,
        excerpt: '示例丙是男的',
        subject_id: a,
        kind: 'fact',
        attribute: 'gender',
        value: '男',
        content: '示例丙是男性。',
        holder_id: 1,
      },
      {
        fragment_id: f,
        excerpt: '示例丁是女的',
        subject_id: b,
        kind: 'fact',
        attribute: 'gender',
        value: '女',
        content: '示例丁是女性。',
        holder_id: 1,
      },
    ],
    null,
    'test',
  );
  const id = addClarificationRequest(
    {
      requestType: 'entity_merge',
      riskLevel: 'medium',
      question: '是同一个人吗？',
      sourceFragmentIds: JSON.stringify([f]),
      relatedEntityIds: JSON.stringify([a, b]),
    },
    'auditor',
  ).id;
  return { id, a, b };
}
const rev = (id: number) => answerRevision(db(), id)!;
const answer = (id: number, choice: unknown) =>
  JSON.parse(answerCheckIssue([String(id), rev(id), JSON.stringify(choice), opId()], 'panel:u').message);
const template = (id: number) => templateView(db(), requestRow(db(), id), 'none');
const block = <K extends ChronicleCheckViewBlock['kind']>(id: number, kind: K) =>
  template(id).blocks.find((b) => b.kind === kind) as Extract<ChronicleCheckViewBlock, { kind: K }> | undefined;
const option = (option: string) => ({ kind: 'option', source: 'template', option });
const rows = (picks: Record<string, unknown>) => ({ kind: 'rows', source: 'template', block: 'rows', picks });
const confirm = (id: number, choice: unknown) => {
  const shown = answer(id, choice);
  expect(shown.state).toBe('preview');
  return JSON.parse(applyCheckAnswerDraft([String(id), String(shown.answerId)], 'panel:u').message);
};
const request = (id: number) =>
  db().prepare('SELECT status, next_ask_after, resolution_note FROM clarification_requests WHERE id = ?').get(id) as {
    status: string;
    next_ask_after: string | null;
    resolution_note: string | null;
  };

describe('answers to a statement request', () => {
  it('"I don\'t know either" closes the request as evidence insufficient', () => {
    const { id } = statementRequest();
    confirm(id, option('unsure'));
    expect(request(id).status).toBe('user_unknown');
  });

  it('refuses an answer to content that changed since the page read it', () => {
    const { id } = statementRequest();
    expect(() =>
      answerCheckIssue([String(id), 'f'.repeat(64), JSON.stringify(option('confirm')), opId()], 'panel:u'),
    ).toThrow('CHECK_CONTENT_CHANGED');
  });

  it('a written answer goes to the check assistant as one line and writes nothing', () => {
    const { id } = statementRequest();
    const before = db().prepare('SELECT COUNT(*) AS n FROM statements').get();
    const sent = answer(id, { kind: 'rewrite', text: '地图册是示例戊借的' });
    expect(sent).toEqual({ id, state: 'assistant', say: '补充：地图册是示例戊借的', typed: '地图册是示例戊借的' });
    expect(answer(id, { kind: 'rewrite', text: '是读书会的新成员', about: '示例戊是谁？' })).toMatchObject({
      say: '回答追问「示例戊是谁？」：是读书会的新成员',
      typed: '是读书会的新成员',
    });
    const asked = {
      category: 'other',
      blocks: [
        { kind: 'choice', id: 'main', options: [{ id: 'a', label: '再问', consequence: '追问', opens: 'ask' }] },
        { kind: 'followup', id: 'ask', question: '「是谁」：', answers: ['伪造的」：话', '是读书会的新成员'] },
      ],
    };
    proposeCheckView([String(id), JSON.stringify(asked), 's-assist', 'assistant'], '核对助手');
    const clicked = answer(id, { kind: 'rewrite', text: '伪造的」：话', about: '「是谁」：' });
    expect(clicked.state).toBe('assistant');
    expect(clicked.typed).toBeUndefined();
    expect(requestAnswers(db(), id)).toEqual([]);
    expect(db().prepare('SELECT COUNT(*) AS n FROM statements').get()).toEqual(before);
    expect(request(id).status).toBe('open');
  });
});

function groupRequest() {
  const f1 = fragment('示例庚佢哋请我睇烟花，示例庚话下个月学潜水。');
  const f2 = fragment('示例庚佢哋又嚟咗。');
  const lead = entity('示例庚');
  const group = entity('示例庚他们', 'group');
  const ids = addStatements(
    [
      {
        fragment_id: f1,
        excerpt: '示例庚佢哋请我睇烟花',
        subject_id: group,
        kind: 'fact',
        content: '示例庚他们请用户看烟花。',
        holder_id: 1,
      },
      {
        fragment_id: f1,
        excerpt: '示例庚话下个月学潜水',
        subject_id: lead,
        kind: 'view',
        content: '示例庚他们说下个月学潜水。',
        holder_id: group,
      },
      {
        fragment_id: f2,
        excerpt: '示例庚佢哋又嚟咗',
        subject_id: group,
        kind: 'fact',
        content: '示例庚他们又来了。',
        holder_id: 1,
      },
      {
        fragment_id: f1,
        excerpt: '示例庚佢哋',
        subject_id: lead,
        kind: 'fact',
        attribute: 'member_of',
        object_id: group,
        content: '示例庚是示例庚他们的成员。',
        holder_id: 1,
      },
    ],
    null,
    'test',
  ).ids;
  const id = addClarificationRequest(
    {
      requestType: 'person_name',
      riskLevel: 'medium',
      question: '示例庚他们里还有谁？',
      sourceFragmentIds: JSON.stringify([f1]),
      relatedEntityIds: JSON.stringify([group]),
    },
    'compiler',
  ).id;
  return { id, f1, f2, lead, group, ids };
}

describe('answers to a request about a group', () => {
  it('shows the group, and a view the check assistant hands in may move all its statements onto the people', () => {
    const { id, f1, f2, lead, group, ids } = groupRequest();
    expect(block(id, 'question')).toMatchObject({ copy: 'group', objectTitle: '示例庚他们' });
    const said = '就是示例庚同示例庚搭档，不用设这个群体';
    expect(answer(id, { kind: 'rewrite', text: said }).state).toBe('assistant');
    const steps = [
      ...ids.map((sid) => ({ op: 'retract', statement: sid })),
      { op: 'create', key: 'new0', type: 'person', name: '示例庚搭档' },
      ...[
        { fragment_id: f1, excerpt: '示例庚佢哋请我睇烟花', subject_id: lead, content: '示例庚请用户看烟花。' },
        { fragment_id: f1, excerpt: '示例庚佢哋请我睇烟花', subject_id: 'new0', content: '示例庚搭档请用户看烟花。' },
        { fragment_id: f2, excerpt: '示例庚佢哋又嚟咗', subject_id: lead, content: '示例庚又来了。' },
        {
          fragment_id: 'answer',
          excerpt: '不用设这个群体',
          subject_id: lead,
          content: '用户说不用设示例庚他们这个群体。',
        },
      ].map((st) => ({ op: 'add', statement: { ...st, kind: 'fact', holder_id: 1 } })),
    ];
    const view = {
      category: 'group',
      blocks: [
        { kind: 'question', text: '「示例庚他们」记在谁名下？' },
        {
          kind: 'choice',
          id: 'main',
          options: [{ id: 'a', label: '改到人身上', consequence: '撤销群体', answer: said, steps }],
        },
      ],
    };
    const proposed = JSON.parse(
      proposeCheckView([String(id), JSON.stringify(view), 's-assist', 'assistant'], 'a').message,
    );
    expect(proposed.options).toEqual([{ id: 'a', confirmable: true, error: null }]);
    const shown = answer(id, { kind: 'option', source: 'generated', option: 'a' });
    expect(shown.state).toBe('preview');
    applyCheckAnswerDraft([String(id), String(shown.answerId)], 'panel:u');
    expect(request(id).status).toBe('resolved');
    const live = db()
      .prepare(
        'SELECT COUNT(*) AS n FROM statements WHERE retracted_at IS NULL AND ? IN (subject_id, object_id, holder_id)',
      )
      .get(group);
    expect(live).toEqual({ n: 0 });
    expect(db().prepare('SELECT COUNT(*) AS n FROM fragments WHERE raw_text = ?').get(said)).toEqual({ n: 1 });
  });

  it('leaves a request with statements waiting on the answer to the adjudicator', () => {
    const group = entity('示例辛他们', 'group');
    const id = addClarificationRequest(
      {
        requestType: 'person_name',
        riskLevel: 'medium',
        question: '谁？',
        context: JSON.stringify({ pending_statements: [{ content: '某人来了。' }] }),
        sourceFragmentIds: JSON.stringify([fragment()]),
        relatedEntityIds: JSON.stringify([group]),
      },
      'compiler',
    ).id;
    expect(block(id, 'question')).toMatchObject({ copy: 'other' });
    expect(block(id, 'per-statement')).toBeUndefined();
  });
});

describe('dissolving a group by hand', () => {
  const live = (groupId: number) =>
    db()
      .prepare(
        'SELECT COUNT(*) AS n FROM statements WHERE retracted_at IS NULL AND ? IN (subject_id, object_id, holder_id)',
      )
      .get(groupId) as { n: number };

  it('lists every statement on the group, the people to pick from, and the memberships that go with it', () => {
    const { id, lead, ids } = groupRequest();
    const table = block(id, 'per-statement')!;
    expect(table.role).toBe('any');
    expect(table.rows.map((r) => [r.statementId, r.allow])).toEqual([
      [ids[0], ['retract']],
      [ids[1], ['unknown', 'retract']],
      [ids[2], ['retract']],
    ]);
    expect(table.rows[0]!.candidates).toEqual([{ id: lead, name: '示例庚', type: 'person' }]);
    expect(table.retract).toEqual([ids[3]]);
  });

  it('needs a pick for every statement but the membership, and no unknown source where the group is the subject', () => {
    const { id, lead, ids } = groupRequest();
    expect(() => answer(id, rows({ [ids[0]!]: lead }))).toThrow('CHECK_PICKS_INCOMPLETE');
    expect(() => answer(id, rows({ [ids[0]!]: 'unknown', [ids[1]!]: lead, [ids[2]!]: 'retract' }))).toThrow(
      'CHECK_BAD_PICK',
    );
    const place = entity('示例地点', 'place');
    expect(() => answer(id, rows({ [ids[0]!]: place, [ids[1]!]: lead, [ids[2]!]: 'retract' }))).toThrow(
      'CHECK_BAD_PICK',
    );
  });

  it('shows the changes without writing, then on confirm moves, retracts and leaves the group with nothing live', () => {
    const { id, lead, group, ids } = groupRequest();
    const partner = entity('示例庚搭档');
    const before = db().prepare('SELECT COUNT(*) AS n FROM statements').get();
    const shown = answer(id, rows({ [ids[0]!]: partner, [ids[1]!]: 'unknown', [ids[2]!]: 'retract' }));
    expect(shown.state).toBe('preview');
    expect(db().prepare('SELECT COUNT(*) AS n FROM statements').get()).toEqual(before);
    const lines = (requestAnswers(db(), id)[0]!.plan as { planLines: Array<{ kind: string; to?: string | null }> })
      .planLines;
    expect(lines.map((l) => l.kind)).toEqual(['rewrite', 'rewrite', 'retract', 'leave']);
    applyCheckAnswerDraft([String(id), String(shown.answerId)], 'panel:u');
    expect(request(id).status).toBe('resolved');
    expect(live(group)).toEqual({ n: 0 });
    const moved = db()
      .prepare(`SELECT subject_id, holder_id FROM statements WHERE retracted_at IS NULL AND content = ?`)
      .get('示例庚他们请用户看烟花。');
    expect(moved).toEqual({ subject_id: partner, holder_id: 1 });
    const unknown = db()
      .prepare(`SELECT subject_id, holder_id FROM statements WHERE retracted_at IS NULL AND content = ?`)
      .get('示例庚他们说下个月学潜水。');
    expect(unknown).toEqual({ subject_id: lead, holder_id: null });
  });

  it('refuses the confirm when the group changed after the changes were shown', () => {
    const { id, lead, group, f1, ids } = groupRequest();
    const shown = answer(id, rows({ [ids[0]!]: lead, [ids[1]!]: lead, [ids[2]!]: lead }));
    addStatements(
      [
        {
          fragment_id: f1,
          excerpt: '示例庚佢哋',
          subject_id: group,
          kind: 'fact',
          content: '新的一条。',
          holder_id: 1,
        },
      ],
      null,
      'test',
    );
    expect(() => applyCheckAnswerDraft([String(id), String(shown.answerId)], 'panel:u')).toThrow(
      'CHECK_CONTENT_CHANGED',
    );
  });

  it('a moved statement keeps the corrections it made and received, and the ranks the user gave it', () => {
    const { id, f1, f2, lead, group, ids } = groupRequest();
    const partner = entity('示例庚搭档');
    const rank = (sid: number) =>
      (db().prepare('SELECT rank FROM statements WHERE id = ?').get(sid) as { rank: string }).rank;
    const [fixer, target] = addStatements(
      [
        {
          fragment_id: f2,
          excerpt: '示例庚佢哋又嚟咗',
          subject_id: lead,
          kind: 'fact',
          content: '示例庚又来了。',
          holder_id: 1,
          corrects: ids[2],
        },
        {
          fragment_id: f1,
          excerpt: '示例庚话下个月学潜水',
          subject_id: partner,
          kind: 'plan',
          content: '示例庚搭档下个月学潜水。',
          holder_id: 1,
        },
      ],
      null,
      'test',
    ).ids as [number, number];
    const [groupFix] = addStatements(
      [
        {
          fragment_id: f1,
          excerpt: '示例庚佢哋请我睇烟花',
          subject_id: group,
          kind: 'fact',
          content: '更正一条。',
          holder_id: 1,
          corrects: target,
        },
      ],
      null,
      'test',
    ).ids as [number];
    db()
      .prepare(
        `INSERT INTO statement_rank_changes (statement_id, old_rank, new_rank, basis_statement_id, basis_clarification_id, effective_at, changed_by, changed_at, reason)
       VALUES (?, 'normal', 'preferred', NULL, ?, '2000-01-03', 'test', '2000-01-03', 'user said so')`,
      )
      .run(ids[0], id);
    db().prepare(`UPDATE statements SET rank = 'preferred' WHERE id = ?`).run(ids[0]);
    expect(rank(ids[2]!)).toBe('deprecated');
    expect(rank(target)).toBe('deprecated');

    const shown = answer(id, rows({ [ids[0]!]: partner, [ids[1]!]: 'unknown', [ids[2]!]: lead, [groupFix]: lead }));
    applyCheckAnswerDraft([String(id), String(shown.answerId)], 'panel:u');

    const now = (content: string) =>
      db().prepare('SELECT id, rank FROM statements WHERE retracted_at IS NULL AND content = ?').get(content) as {
        id: number;
        rank: string;
      };
    const corrected = now('示例庚他们又来了。');
    expect(corrected.rank).toBe('deprecated');
    expect(
      db()
        .prepare(`SELECT 1 FROM statement_links WHERE from_id = ? AND to_id = ? AND kind = 'corrects'`)
        .get(fixer, corrected.id),
    ).toBeTruthy();
    const fix = now('更正一条。');
    expect(rank(target)).toBe('deprecated');
    expect(
      db()
        .prepare(`SELECT 1 FROM statement_links WHERE from_id = ? AND to_id = ? AND kind = 'corrects'`)
        .get(fix.id, target),
    ).toBeTruthy();
    expect(now('示例庚他们请用户看烟花。').rank).toBe('preferred');
    expect(live(group)).toEqual({ n: 0 });
  });

  it('a rank resting on a moved statement, and a later decision the same day, survive the move', () => {
    const { id, f2, lead, ids } = groupRequest();
    const rank = (sid: number) =>
      (db().prepare('SELECT rank FROM statements WHERE id = ?').get(sid) as { rank: string }).rank;
    const change = (statement: number, to: string, basis: number | null, clarification: number | null) => {
      db()
        .prepare(
          `INSERT INTO statement_rank_changes (statement_id, old_rank, new_rank, basis_statement_id, basis_clarification_id, effective_at, changed_by, changed_at, reason)
           VALUES (?, 'normal', ?, ?, ?, '2000-01-03', 'test', '2000-01-03', 'test')`,
        )
        .run(statement, to, basis, clarification);
      db().prepare('UPDATE statements SET rank = ? WHERE id = ?').run(to, statement);
    };
    const [outside] = addStatements(
      [
        {
          fragment_id: f2,
          excerpt: '示例庚佢哋又嚟咗',
          subject_id: lead,
          kind: 'fact',
          content: '示例庚来过。',
          holder_id: 1,
        },
      ],
      null,
      'test',
    ).ids as [number];
    change(outside, 'deprecated', ids[1]!, null);
    addStatements(
      [
        {
          fragment_id: f2,
          excerpt: '示例庚佢哋又嚟咗',
          subject_id: lead,
          kind: 'fact',
          content: '纠正。',
          holder_id: 1,
          corrects: ids[2],
        },
      ],
      null,
      'test',
    );
    change(ids[2]!, 'preferred', null, id);
    expect(rank(outside)).toBe('deprecated');
    expect(rank(ids[2]!)).toBe('preferred');

    const shown = answer(id, rows({ [ids[0]!]: lead, [ids[1]!]: lead, [ids[2]!]: lead }));
    applyCheckAnswerDraft([String(id), String(shown.answerId)], 'panel:u');

    expect(rank(outside)).toBe('deprecated');
    const moved = db()
      .prepare(`SELECT rank FROM statements WHERE retracted_at IS NULL AND content = ?`)
      .get('示例庚他们又来了。') as { rank: string };
    expect(moved.rank).toBe('preferred');
  });

  it('a dissolve is undone as a whole: the statements on the group are back and the moved ones retracted', () => {
    const { id, lead, group, ids } = groupRequest();
    const partner = entity('示例庚搭档');
    const statements = () => db().prepare('SELECT * FROM statements WHERE id <= ? ORDER BY id').all(ids[3]);
    const before = statements();
    const shown = answer(id, rows({ [ids[0]!]: partner, [ids[1]!]: lead, [ids[2]!]: 'retract' }));
    applyCheckAnswerDraft([String(id), String(shown.answerId)], 'panel:u');
    expect(live(group)).toEqual({ n: 0 });
    undoCheckAnswer([String(id)], 'panel:u');
    expect(statements()).toEqual(before);
    expect(live(group)).toEqual({ n: 4 });
    expect(
      db().prepare('SELECT COUNT(*) AS n FROM statements WHERE id > ? AND retracted_at IS NULL').get(ids[3]),
    ).toEqual({ n: 0 });
    expect(request(id).status).toBe('open');
  });

  it('a moved statement keeps the day it was said, and a derived contradiction does not stop the dissolve', () => {
    const { id, f1, lead, group, ids } = groupRequest();
    db().prepare(`UPDATE statements SET said_at = '2026-03-30' WHERE id = ?`).run(ids[0]);
    const [other] = addStatements(
      [
        {
          fragment_id: f1,
          excerpt: '示例庚话下个月学潜水',
          subject_id: lead,
          kind: 'fact',
          attribute: 'gender',
          value: '女',
          content: '示例庚是女性。',
          holder_id: 1,
        },
      ],
      null,
      'test',
    ).ids as [number];
    const [spoken] = addStatements(
      [
        {
          fragment_id: f1,
          excerpt: '示例庚佢哋请我睇烟花',
          subject_id: lead,
          kind: 'fact',
          attribute: 'gender',
          value: '男',
          content: '示例庚是男性。',
          holder_id: group,
        },
      ],
      null,
      'test',
    ).ids as [number];
    expect(
      db()
        .prepare(`SELECT 1 FROM statement_links WHERE from_id = ? AND to_id = ? AND kind = 'contradicts'`)
        .get(spoken, other),
    ).toBeTruthy();
    const shown = answer(id, rows({ [ids[0]!]: lead, [ids[1]!]: lead, [ids[2]!]: lead, [spoken]: 'unknown' }));
    applyCheckAnswerDraft([String(id), String(shown.answerId)], 'panel:u');
    const moved = db()
      .prepare(`SELECT said_at FROM statements WHERE retracted_at IS NULL AND content = ?`)
      .get('示例庚他们请用户看烟花。') as { said_at: string };
    expect(moved.said_at).toBe('2026-03-30');
    const again = db()
      .prepare(`SELECT id FROM statements WHERE retracted_at IS NULL AND content = ?`)
      .get('示例庚是男性。') as { id: number };
    expect(
      db()
        .prepare(`SELECT 1 FROM statement_links WHERE from_id = ? AND to_id = ? AND kind = 'contradicts'`)
        .get(again.id, other),
    ).toBeTruthy();
  });
});

describe('the old slow drafting path', () => {
  it('is gone: no propose-check-answer or draft-state write, for any group', () => {
    for (const op of ['propose-check-answer', 'set-check-answer-draft-state']) {
      expect(Object.keys(CHECK_ANSWER_OPS)).not.toContain(op);
      expect(CONTAINER_WRITE_GRANTS[op]).toBeUndefined();
      expect(HOST_ONLY_CHRONICLE_WRITE_OPS.has(op)).toBe(false);
    }
  });
});

describe('answers to a duplicate-person request', () => {
  it('merges with the picked value, and the merge can be undone', () => {
    const { id, a, b } = pairRequest();
    const merge = block(id, 'choice')!.options.find((o) => o.id === 'merge')!;
    expect(merge.merge!.facts.find((f) => f.attribute === 'gender')?.conflict).toBe(true);
    confirm(id, { kind: 'merge', source: 'template', keep: a, picks: { gender: b } });
    expect(request(id).status).toBe('resolved');
    expect(db().prepare('SELECT merged_into FROM entities WHERE id = ?').get(b)).toEqual({ merged_into: a });
    const ranks = db()
      .prepare(`SELECT value, rank FROM statements WHERE attribute = 'gender' ORDER BY value`)
      .all() as Array<{ value: string; rank: string }>;
    expect(ranks).toEqual([
      { value: '女', rank: 'normal' },
      { value: '男', rank: 'deprecated' },
    ]);
    undoCheckAnswer([String(id)], 'panel:u');
    expect(db().prepare('SELECT merged_into FROM entities WHERE id = ?').get(b)).toEqual({ merged_into: null });
    expect(
      (
        db().prepare(`SELECT rank FROM statements WHERE attribute = 'gender' AND value = '男'`).get() as {
          rank: string;
        }
      ).rank,
    ).toBe('normal');
    expect(request(id).status).toBe('open');
  });

  it('refuses a merge when a profile changed after the page read it', () => {
    const { id, a, b } = pairRequest();
    const seen = rev(id);
    const f = Number(
      db()
        .prepare(
          `INSERT INTO fragments (raw_text, conversation_date, created_at) VALUES ('示例丁住在示例市。', '2000-01-04', '2000-01-04T00:00:00Z')`,
        )
        .run().lastInsertRowid,
    );
    addStatements(
      [
        {
          fragment_id: f,
          excerpt: '示例丁住在示例市',
          subject_id: b,
          kind: 'fact',
          content: '示例丁住在示例市。',
          holder_id: 1,
        },
      ],
      null,
      'test',
    );
    expect(() =>
      answerCheckIssue(
        [String(id), seen, JSON.stringify({ kind: 'merge', source: 'template', keep: a, picks: {} }), opId()],
        'panel:u',
      ),
    ).toThrow('CHECK_CONTENT_CHANGED');
    expect(db().prepare('SELECT merged_into FROM entities WHERE id = ?').get(b)).toEqual({ merged_into: null });
  });

  it('leaves a request with statements waiting on the answer to the adjudicator', () => {
    const a = entity('示例庚');
    const b = entity('示例辛');
    const id = addClarificationRequest(
      {
        requestType: 'person_merge',
        riskLevel: 'medium',
        question: '是同一个人吗？',
        context: JSON.stringify({ pending_statements: [{ fragment_id: 1, excerpt: 'x', content: 'y' }] }),
        sourceFragmentIds: '[]',
        relatedEntityIds: JSON.stringify([a, b]),
      },
      'auditor',
    ).id;
    expect(block(id, 'question')).toMatchObject({ copy: 'other' });
    expect(() => answer(id, { kind: 'merge', source: 'template', keep: a, picks: {} })).toThrow('CHECK_NO_PAIR');
  });

  it('not the same person keeps both and marks the pair different', () => {
    const { id, a, b } = pairRequest();
    confirm(id, option('notsame'));
    expect(request(id).status).toBe('resolved');
    expect(
      db()
        .prepare('SELECT status FROM entity_identity_links WHERE entity_a = ? AND entity_b = ?')
        .get(Math.min(a, b), Math.max(a, b)),
    ).toEqual({ status: 'different' });
    undoCheckAnswer([String(id)], 'panel:u');
    expect(request(id).status).toBe('open');
    expect(db().prepare('SELECT COUNT(*) AS n FROM entity_identity_links').get()).toEqual({ n: 0 });
  });

  it('a merge is undone through the general undo as well', () => {
    const { id, a, b } = pairRequest();
    confirm(id, { kind: 'merge', source: 'template', keep: a, picks: { gender: b } });
    undoCheckAnswer([String(id)], 'panel:u');
    expect(db().prepare('SELECT merged_into FROM entities WHERE id = ?').get(b)).toEqual({ merged_into: null });
    expect(request(id).status).toBe('open');
  });

  it('asks again after 14 days when unsure, and marks the pair doubtful on the third time', () => {
    const { id } = pairRequest();
    confirm(id, option('unsure'));
    const next = Date.parse(request(id).next_ask_after!);
    expect(next - Date.now()).toBeGreaterThan(13.9 * 86_400_000);
    expect(request(id).status).toBe('open');
    confirm(id, option('unsure'));
    expect(block(id, 'choice')!.options.find((o) => o.id === 'unsure')).toMatchObject({ copy: 'unsureLast' });
    confirm(id, option('unsure'));
    expect(request(id).status).toBe('user_unknown');
    expect(request(id).resolution_note).toContain('存疑');
  });
});

describe('template views', () => {
  const kinds = (id: number) => template(id).blocks.map((b) => b.kind);
  const options = (id: number) =>
    block(id, 'choice')!.options.map((o) => [o.id, o.copy, o.confirmable, o.opens, o.draft ?? null]);

  it('a duplicate pair: merge with its table, not the same person, not sure', () => {
    const { id, a, b } = pairRequest();
    expect(kinds(id)).toEqual(['question', 'choice', 'change-list', 'change-list', 'change-list']);
    expect(options(id).map((o) => o[0])).toEqual(['merge', 'notsame', 'unsure']);
    const table = block(id, 'choice')!.options[0]!.merge!;
    expect(table.entities.map((e) => e.id)).toEqual([a, b]);
    const lines = (block(id, 'change-list') as { lines: Array<{ kind: string }> }).lines.map((l) => l.kind);
    expect(lines).toEqual(['merge', 'rank']);
  });

  it('a group: a per-statement table, write it myself, not sure', () => {
    const { id } = groupRequest();
    expect(kinds(id)).toEqual(['question', 'choice', 'per-statement', 'followup', 'change-list']);
    expect(options(id).map((o) => o[0])).toEqual(['rows', 'write', 'unsure']);
    expect(block(id, 'choice')!.recommended).toBe('rows');
  });

  it('anything else: the question, a sentence of my own, not sure', () => {
    const id = addClarificationRequest(
      {
        requestType: 'person_gender',
        riskLevel: 'low',
        question: '示例壬是男是女？',
        sourceFragmentIds: JSON.stringify([fragment()]),
        relatedEntityIds: JSON.stringify([entity('示例壬')]),
      },
      'compiler',
    ).id;
    expect(kinds(id)).toEqual(['question', 'choice', 'followup', 'change-list']);
    expect(block(id, 'question')).toMatchObject({ copy: 'other', text: '示例壬是男是女？' });
    expect(options(id).map((o) => o[0])).toEqual(['write', 'unsure']);
    expect(answer(id, { kind: 'rewrite', text: '女的' }).state).toBe('assistant');
  });

  it('refuses an option a template does not have, and a source it was not given', () => {
    const { id } = statementRequest();
    expect(() => answer(id, option('zz'))).toThrow('CHECK_NO_SUCH_OPTION');
    expect(() => answer(id, { kind: 'option', option: 'confirm' })).toThrow('invalid choice');
    expect(() => answer(id, { ...option('confirm'), source: 'generated' })).toThrow('CHECK_NO_VIEW');
  });
});

describe('undoing an answer', () => {
  it('undoes a merge answer', () => {
    const { id, a, b } = pairRequest();
    confirm(id, { kind: 'merge', source: 'template', keep: a, picks: {} });
    undoCheckAnswer([String(id)], 'panel:u');
    expect(db().prepare('SELECT merged_into FROM entities WHERE id = ?').get(b)).toEqual({ merged_into: null });
  });

  it('drops the keys of the removed answer switch when the schema is applied', () => {
    const put = db().prepare(
      `INSERT INTO check_switches (key, value, updated_at, updated_by) VALUES (?, 'off', '2000-01-01T00:00:00Z', 'test')`,
    );
    put.run('check_answers.mode');
    put.run('check_autofix.mode');
    applyCheckAnswerSchema(db());
    const keys = (db().prepare('SELECT key FROM check_switches').all() as Array<{ key: string }>).map((r) => r.key);
    expect(keys).toContain('check_autofix.mode');
    expect(keys).not.toContain('check_answers.mode');
  });

  it('writes every confirmed answer without a batch limit', () => {
    const ids = Array.from({ length: 7 }, () => statementRequest().id);
    for (const id of ids) expect(confirm(id, option('confirm')).state).toBe('applied');
  });
});
