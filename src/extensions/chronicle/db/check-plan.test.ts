import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { answerCheckIssue, answerRevision, applyCheckAnswerDraft, undoCheckAnswer } from './check-answers.js';
import { proposeCheckView } from './check-views.js';
import {
  executePlan,
  parsePlanSteps,
  planBasis,
  recordPlanInverses,
  requestScope,
  tryPlan,
  type PlanRun,
} from './check-plan.js';
import { getWritableDb } from './connection.js';
import { applyReadOp } from './dispatch.js';
import { addStatements, retractStatement, restoreRetractedStatement, setStatementRank } from './statements.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';
import { addClarificationRequest } from './writes-topics.js';

let testDir: string;
beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('check-plan-'));
});
afterEach(() => teardownChronicleTestDb(testDir));

const db = () => getWritableDb();
const TEXT = '示例甲说示例乙是他表妹。大家叫示例乙阿乙。示例乙在示例社。';
let op = 0;
const opId = () => `op-plan-${String(++op).padStart(4, '0')}`;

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

let requests = 0;
function setup() {
  const f = fragment();
  const outside = fragment('示例丙在别处。');
  const n = ++requests;
  const a = entity(`示例甲${n}`);
  const b = entity(`示例乙${n}`);
  const c = entity(`示例丙${n}`);
  const club = entity(`示例社${n}`, 'group');
  const [sid, alias, member, far] = addStatements(
    [
      {
        fragment_id: f,
        excerpt: '示例乙是他表妹',
        subject_id: b,
        kind: 'fact',
        content: '示例乙是示例甲的表妹。',
        holder_id: a,
      },
      {
        fragment_id: f,
        excerpt: '大家叫示例乙阿乙',
        subject_id: b,
        kind: 'fact',
        attribute: 'addressed_as',
        value: '阿乙',
        content: '用户叫示例乙阿乙。',
        holder_id: 1,
      },
      {
        fragment_id: f,
        excerpt: '示例乙在示例社',
        subject_id: b,
        kind: 'fact',
        attribute: 'member_of',
        object_id: club,
        content: '示例乙是示例社的成员。',
        holder_id: 1,
      },
      {
        fragment_id: outside,
        excerpt: '示例丙在别处',
        subject_id: c,
        kind: 'fact',
        content: '示例丙在别处。',
        holder_id: 1,
      },
    ],
    null,
    'test',
  ).ids as [number, number, number, number];
  const id = addClarificationRequest(
    {
      requestType: 'correction_target',
      riskLevel: 'medium',
      question: '这条陈述可能有误',
      context: JSON.stringify({ statement_id: sid }),
      sourceFragmentIds: JSON.stringify([f]),
      relatedEntityIds: JSON.stringify([a, b]),
    },
    'auditor',
  ).id;
  return { id, f, outside, a, b, c, club, sid, alias, member, far };
}

function run(id: number, extra: number[] = []): PlanRun {
  const row = db().prepare('SELECT context, source_fragment_ids FROM clarification_requests WHERE id = ?').get(id) as {
    context: string;
    source_fragment_ids: string;
  };
  const named = [Number((JSON.parse(row.context) as { statement_id: number }).statement_id)];
  return {
    scope: requestScope(db(), id, named, JSON.parse(row.source_fragment_ids) as number[], extra, 10),
    answerText: '示例乙其实是示例甲的堂妹',
    resolution: { status: 'resolved', note: '用户回答' },
    actor: 'panel:u',
  };
}

function apply(id: number, rawSteps: unknown[], extra: number[] = []) {
  const steps = parsePlanSteps(rawSteps);
  return db().transaction(() => {
    const answerId = Number(
      db()
        .prepare(
          `INSERT INTO clarification_answers (request_id, choice, input, plan, state, operation_id, actor, created_at, applied_at)
           VALUES (?, 'rewrite', '{}', '{}', 'applied', ?, 'panel:u', '2000-01-05', '2000-01-05')`,
        )
        .run(id, opId()).lastInsertRowid,
    );
    const result = executePlan(db(), steps, run(id, extra));
    recordPlanInverses(db(), answerId, result.done);
    return { answerId, ...result };
  })();
}

const undo = (id: number) => JSON.parse(undoCheckAnswer([String(id)], 'panel:u').message) as { state: string };

function state() {
  const all = (sql: string) => db().prepare(sql).all();
  return {
    statements: all('SELECT * FROM statements ORDER BY id'),
    names: all(
      'SELECT entity_id, name, kind, perspective_id, statement_id, created_at FROM entity_names ORDER BY entity_id, name, kind',
    ),
    entities: all('SELECT id, type, canonical_name, display_name, aliases, merged_into FROM entities ORDER BY id'),
    links: all('SELECT from_id, to_id, kind FROM statement_links ORDER BY from_id, to_id, kind'),
    identity: all('SELECT entity_a, entity_b, status, resolved_at FROM entity_identity_links ORDER BY id'),
    parents: all('SELECT occurrence_id, parent_id FROM occurrence_parents ORDER BY occurrence_id'),
    requests: all(
      'SELECT id, status, resolved_at, next_ask_after, resolution_note FROM clarification_requests ORDER BY id',
    ),
  };
}
type State = ReturnType<typeof state>;

function expectRestored(before: State) {
  const after = state();
  const ids = new Set(before.statements.map((s) => (s as { id: number }).id));
  expect(after.statements.filter((s) => ids.has((s as { id: number }).id))).toEqual(before.statements);
  for (const s of after.statements.filter((s) => !ids.has((s as { id: number }).id)))
    expect((s as { retracted_at: string | null }).retracted_at).not.toBeNull();
  expect(after.names).toEqual(before.names);
  expect(
    after.links.filter((l) => ids.has((l as { from_id: number }).from_id) && ids.has((l as { to_id: number }).to_id)),
  ).toEqual(before.links);
  const entityIds = new Set(before.entities.map((e) => (e as { id: number }).id));
  expect(after.entities.filter((e) => entityIds.has((e as { id: number }).id))).toEqual(before.entities);
  for (const e of after.entities.filter((e) => !entityIds.has((e as { id: number }).id))) {
    const live = db()
      .prepare(
        'SELECT COUNT(*) AS n FROM statements WHERE retracted_at IS NULL AND ? IN (subject_id, object_id, holder_id)',
      )
      .get((e as { id: number }).id);
    expect(live).toEqual({ n: 0 });
  }
  expect(after.identity).toEqual(before.identity);
  expect(after.parents).toEqual(before.parents);
  expect(after.requests).toEqual(before.requests);
}

describe('each step written and undone leaves the data as it was', () => {
  it('retract, including the name the statement gave its subject', () => {
    const { id, alias, b } = setup();
    const before = state();
    apply(id, [{ op: 'retract', statement: alias }]);
    expect(db().prepare(`SELECT COUNT(*) AS n FROM entity_names WHERE entity_id = ? AND name = '阿乙'`).get(b)).toEqual(
      {
        n: 0,
      },
    );
    expect(undo(id).state).toBe('undone');
    expectRestored(before);
  });

  it('add, quoting the fragment or the answer', () => {
    const { id, f, a, b } = setup();
    const before = state();
    const r = apply(id, [
      {
        op: 'add',
        statement: {
          fragment_id: f,
          excerpt: '示例甲说',
          subject_id: a,
          kind: 'view',
          content: '示例甲讲了示例乙的事。',
          holder_id: a,
        },
      },
      {
        op: 'add',
        statement: {
          fragment_id: 'answer',
          excerpt: '堂妹',
          subject_id: b,
          kind: 'fact',
          content: '示例乙是示例甲的堂妹。',
          holder_id: 1,
        },
      },
    ]);
    expect(r.written.statements).toHaveLength(2);
    expect(r.written.fragment).not.toBeNull();
    undo(id);
    expectRestored(before);
  });

  it('rewrite keeps the day said and the history, and the undo moves the history back', () => {
    const { id, sid, a, c, f } = setup();
    const [fix] = addStatements(
      [
        {
          fragment_id: f,
          excerpt: '他表妹',
          subject_id: a,
          kind: 'view',
          content: '示例甲说的是表妹。',
          holder_id: 1,
          retells: [sid],
        },
      ],
      null,
      'test',
    ).ids;
    db().prepare(`UPDATE statements SET said_at = '1999-12-31' WHERE id = ?`).run(sid);
    const before = state();
    const r = apply(id, [{ op: 'rewrite', statement: sid, set: { holder_id: c, content: '示例丙说示例乙是表妹。' } }]);
    const rewritten = r.written.statements[0]!;
    expect(db().prepare('SELECT said_at, holder_id FROM statements WHERE id = ?').get(rewritten)).toEqual({
      said_at: '1999-12-31',
      holder_id: c,
    });
    expect(db().prepare('SELECT to_id FROM statement_links WHERE from_id = ?').get(fix)).toEqual({ to_id: rewritten });
    expect(r.lines.map((l) => [l.kind, l.text, l.to])).toEqual([
      ['rewrite', '示例乙是示例甲的表妹。', '示例丙说示例乙是表妹。'],
    ]);
    undo(id);
    expectRestored(before);
  });

  it('rank, confirm with preference, and the request reopening', () => {
    const { id, sid, alias } = setup();
    const before = state();
    apply(id, [
      { op: 'confirm', statement: sid, prefer: true },
      { op: 'rank', statement: alias, rank: 'deprecated' },
    ]);
    expect(db().prepare('SELECT rank FROM statements WHERE id = ?').get(sid)).toEqual({ rank: 'preferred' });
    expect(db().prepare('SELECT rank FROM statements WHERE id = ?').get(alias)).toEqual({ rank: 'deprecated' });
    undo(id);
    expectRestored(before);
  });

  it('create, join and leave a group, and a name', () => {
    const { id, f, b, member } = setup();
    const before = state();
    const r = apply(id, [
      { op: 'create', key: 'new0', type: 'group', name: '示例家' },
      {
        op: 'member',
        action: 'join',
        entity: b,
        group: 'new0',
        fragment_id: f,
        excerpt: '示例乙是他表妹',
        content: '示例乙是示例家的人。',
        holder_id: 1,
      },
      { op: 'member', action: 'leave', statement: member },
      {
        op: 'alias',
        entity: b,
        attribute: 'misheard_as',
        value: '示例一',
        fragment_id: 'answer',
        excerpt: '示例乙',
        content: '示例乙被听成示例一。',
      },
    ]);
    expect(r.lines.map((l) => l.kind)).toEqual(['create', 'join', 'alias', 'leave']);
    expect(db().prepare(`SELECT COUNT(*) AS n FROM entity_names WHERE name = '示例一'`).get()).toEqual({ n: 1 });
    undo(id);
    expectRestored(before);
  });

  it('a profile created and never named is removed again', () => {
    const { id } = setup();
    const before = state();
    apply(id, [{ op: 'create', key: 'new0', type: 'person', name: '示例无名' }]);
    undo(id);
    expectRestored(before);
    expect(db().prepare(`SELECT COUNT(*) AS n FROM entities WHERE display_name = '示例无名'`).get()).toEqual({ n: 0 });
  });

  it('merge with a new name, and not the same', () => {
    const { id, a, c } = setup();
    const d = entity('示例丁');
    const before = state();
    apply(id, [
      { op: 'merge', keep: a, gone: d, name: 'gone' },
      { op: 'different', a, b: c },
    ]);
    expect(db().prepare('SELECT display_name FROM entities WHERE id = ?').get(a)).toEqual({ display_name: '示例丁' });
    expect(db().prepare('SELECT status FROM entity_identity_links').get()).toEqual({ status: 'different' });
    undo(id);
    expectRestored(before);
  });

  it('refuses a merge the profiles cannot take, with a reason the panel can name', () => {
    const { id, a } = setup();
    expect(() => apply(id, [{ op: 'merge', keep: a, gone: entity('示例地点', 'place') }])).toThrow('CHECK_MERGE_TYPE');
    const gone = entity('示例戊');
    db().prepare('UPDATE entities SET merged_into = ? WHERE id = ?').run(entity('示例己'), gone);
    expect(() => apply(id, [{ op: 'merge', keep: a, gone }])).toThrow('CHECK_PROFILE_MERGED');
    const middle = entity('示例庚');
    db().prepare('UPDATE entities SET merged_into = ? WHERE id = ?').run(middle, entity('示例辛'));
    expect(() => apply(id, [{ op: 'merge', keep: a, gone: middle }])).toThrow('CHECK_MERGE_CHAIN');
  });

  it('filing under an occurrence and under a larger one', () => {
    const { id, sid, alias } = setup();
    const day = entity('示例聚会', 'occurrence');
    const trip = entity('示例旅行', 'occurrence');
    const before = state();
    apply(id, [
      { op: 'occurrence', statements: [sid, alias], occurrence: day },
      { op: 'occurrence', occurrence: day, parent: trip },
    ]);
    expect(db().prepare('SELECT occurrence_id FROM statements WHERE id = ?').get(sid)).toEqual({ occurrence_id: day });
    undo(id);
    expectRestored(before);
  });

  it('close: unknown, or ask again later', () => {
    const { id } = setup();
    const before = state();
    apply(id, [{ op: 'close', how: 'unknown' }]);
    expect(db().prepare('SELECT status FROM clarification_requests WHERE id = ?').get(id)).toEqual({
      status: 'user_unknown',
    });
    undo(id);
    expectRestored(before);
    apply(id, [{ op: 'close', how: 'ask_later', days: 7 }]);
    expect(db().prepare('SELECT status FROM clarification_requests WHERE id = ?').get(id)).toEqual({ status: 'open' });
    undo(id);
    expectRestored(before);
  });
});

describe('names given by retracted statements', () => {
  const names = (entityId: number) => {
    const res = applyReadOp({ op: 'view-profile', argv: [JSON.stringify({ entity_id: entityId })] });
    if (!res.ok) throw new Error(res.error);
    return (res.payload as { names: Array<{ name: string }> }).names.map((n) => n.name);
  };

  it('a name row left by a statement retracted before names followed retractions is not shown', () => {
    const { b, alias } = setup();
    expect(names(b)).toContain('阿乙');
    db().prepare(`UPDATE statements SET retracted_at = '2000-01-04', retracted_reason = 'old' WHERE id = ?`).run(alias);
    expect(names(b)).not.toContain('阿乙');
  });
});

describe('a plan is checked before it is tried', () => {
  it('refuses a statement outside the request, unless the user added it', () => {
    const { id, far } = setup();
    expect(() => apply(id, [{ op: 'retract', statement: far }])).toThrow('not one this request is about');
    expect(db().prepare('SELECT COUNT(*) AS n FROM clarification_answers').get()).toEqual({ n: 0 });
    apply(id, [{ op: 'retract', statement: far }], [far]);
    expect(db().prepare('SELECT retracted_at FROM statements WHERE id = ?').get(far)).not.toEqual({
      retracted_at: null,
    });
  });

  it('refuses merged or missing profiles, keys not created, too many new profiles, unknown fields', () => {
    const { id, a, f } = setup();
    const gone = entity('示例旧');
    db().prepare('UPDATE entities SET merged_into = ? WHERE id = ?').run(a, gone);
    expect(() => apply(id, [{ op: 'different', a, b: gone }])).toThrow(`profile ${gone} was merged`);
    expect(() => apply(id, [{ op: 'different', a, b: 99999 }])).toThrow('profile 99999 not found');
    expect(() =>
      apply(id, [
        {
          op: 'add',
          statement: {
            fragment_id: f,
            excerpt: '示例甲说',
            subject_id: 'new3',
            kind: 'fact',
            content: 'x',
            holder_id: 1,
          },
        },
      ]),
    ).toThrow('new3 is not a profile this plan creates');
    const creates = (n: number, type: string) =>
      Array.from({ length: n }, (_, i) => ({ op: 'create', key: `new${i}`, type, name: `示例新${type}${i}` }));
    expect(() => apply(id, creates(4, 'person'))).toThrow('at most 3 new profiles');
    expect(() => apply(id, creates(2, 'group'))).toThrow('at most 3 new profiles and 1 new group');
    apply(id, [...creates(3, 'person'), { op: 'create', key: 'new9', type: 'group', name: '示例新组' }]);
    expect(() => parsePlanSteps([{ op: 'rewrite', statement: 1, set: { said_at: '2000-01-01' } }])).toThrow(
      'field said_at cannot be rewritten',
    );
    expect(() => parsePlanSteps([{ op: 'drop-table' }])).toThrow('unknown step');
  });

  it('ids given as strings are read as the write functions read them, before the scope check', () => {
    const { id, f, b, sid, far, a } = setup();
    const correction = (target: unknown) => ({
      op: 'add',
      statement: {
        fragment_id: String(f),
        excerpt: '示例甲说',
        subject_id: String(b),
        kind: 'fact',
        content: '示例乙不是表妹。',
        holder_id: '1',
        corrects: target,
      },
    });
    expect(() => apply(id, [correction(String(far))])).toThrow(`statement ${far} is not one this request is about`);
    expect(() => apply(id, [correction([` ${far} `])])).toThrow(`statement ${far} is not one this request is about`);
    expect(db().prepare('SELECT rank FROM statements WHERE id = ?').get(far)).toEqual({ rank: 'normal' });
    const gone = entity('示例并走');
    db().prepare('UPDATE entities SET merged_into = ? WHERE id = ?').run(a, gone);
    expect(() => apply(id, [{ op: 'rewrite', statement: sid, set: { holder_id: String(gone) } }])).toThrow(
      `profile ${gone} was merged`,
    );
    const before = state();
    const steps = parsePlanSteps([correction(String(sid))]);
    expect(steps[0]).toMatchObject({ statement: { corrects: sid, subject_id: b, holder_id: 1, fragment_id: f } });
    const basis = planBasis(db(), steps, null);
    db().prepare(`UPDATE statements SET time_text = '某天' WHERE id = ?`).run(sid);
    expect(planBasis(db(), steps, null)).not.toBe(basis);
    db().prepare('UPDATE statements SET time_text = NULL WHERE id = ?').run(sid);
    apply(id, [correction(String(sid))]);
    expect(db().prepare('SELECT rank FROM statements WHERE id = ?').get(sid)).toEqual({ rank: 'deprecated' });
    undo(id);
    expectRestored(before);
  });

  it('a dry run leaves no row behind', () => {
    const { id, sid, f, b } = setup();
    const before = state();
    const count = (t: string) => db().prepare(`SELECT COUNT(*) AS n FROM ${t}`).get();
    const audit = count('audit_log');
    const fragments = count('fragments');
    const lines = tryPlan(
      db(),
      parsePlanSteps([
        { op: 'create', key: 'new0', type: 'person', name: '示例戊' },
        { op: 'rewrite', statement: sid, set: { holder_id: 'new0' } },
        {
          op: 'alias',
          entity: b,
          attribute: 'name',
          value: '示例乙乙',
          fragment_id: 'answer',
          excerpt: '堂妹',
          content: '示例乙也叫示例乙乙。',
        },
        {
          op: 'add',
          statement: { fragment_id: f, excerpt: '示例甲说', subject_id: b, kind: 'fact', content: 'y', holder_id: 1 },
        },
      ]),
      run(id),
    );
    expect(lines.map((l) => l.kind)).toEqual(['create', 'rewrite', 'alias', 'add']);
    expect(state()).toEqual(before);
    expect(count('audit_log')).toEqual(audit);
    expect(count('fragments')).toEqual(fragments);
  });

  it('the basis changes when a statement or profile the plan reads changes', () => {
    const { id, sid, b } = setup();
    const steps = parsePlanSteps([{ op: 'rewrite', statement: sid, set: { subject_id: b } }]);
    const basis = planBasis(db(), steps, answerRevision(db(), id));
    expect(planBasis(db(), steps, answerRevision(db(), id))).toBe(basis);
    db().prepare(`UPDATE entities SET display_name = '示例乙改' WHERE id = ?`).run(b);
    expect(planBasis(db(), steps, answerRevision(db(), id))).not.toBe(basis);
  });
});

describe('the panel paths', () => {
  function confirmOption(id: number, option: string) {
    const shown = JSON.parse(
      answerCheckIssue(
        [String(id), answerRevision(db(), id)!, JSON.stringify({ kind: 'option', source: 'template', option }), opId()],
        'panel:u',
      ).message,
    ) as { answerId: number };
    return applyCheckAnswerDraft([String(id), String(shown.answerId)], 'panel:u');
  }

  function draft(id: number, steps: unknown[]) {
    const view = {
      category: 'other',
      blocks: [{ kind: 'choice', id: 'main', options: [{ id: 'a', label: '改', consequence: '按计划改', steps }] }],
    };
    proposeCheckView([String(id), JSON.stringify(view), 's-plan', 'assistant'], 'assistant');
    const shown = JSON.parse(
      answerCheckIssue(
        [
          String(id),
          answerRevision(db(), id)!,
          JSON.stringify({ kind: 'option', source: 'generated', option: 'a' }),
          opId(),
        ],
        'panel:u',
      ).message,
    ) as { answerId: number; state: string };
    expect(shown.state).toBe('preview');
    return shown.answerId;
  }

  it('a plan the check assistant hands in is shown in the page shape, written, and undone as a whole', () => {
    const { id, sid } = setup();
    const before = state();
    const answerId = draft(id, [
      { op: 'create', key: 'new0', type: 'person', name: '示例戊' },
      { op: 'rewrite', statement: sid, set: { holder_id: 'new0' } },
    ]);
    const plan = JSON.parse(
      (db().prepare('SELECT plan FROM clarification_answers WHERE id = ?').get(answerId) as { plan: string }).plan,
    ) as { lines: Array<{ kind: string; text: string }> };
    expect(plan.lines.map((l) => l.kind)).toEqual(['retract', 'add', 'create']);
    expect(state()).toEqual(before);
    applyCheckAnswerDraft([String(id), String(answerId)], 'panel:u');
    expect(db().prepare('SELECT status FROM clarification_requests WHERE id = ?').get(id)).toEqual({
      status: 'resolved',
    });
    expect(undo(id).state).toBe('undone');
    expectRestored(before);
  });

  it('refuses the confirm when a statement the draft changes was written after it was shown', () => {
    const { id, sid } = setup();
    const answerId = draft(id, [{ op: 'rewrite', statement: sid, set: { content: '示例乙是示例甲的堂妹。' } }]);
    setStatementRank(
      { id: sid, rank: 'deprecated', basisStatementId: null, basisClarificationId: closedRequest(), reason: 'test' },
      'test',
    );
    expect(() => applyCheckAnswerDraft([String(id), String(answerId)], 'panel:u')).toThrow('CHECK_CONTENT_CHANGED');
  });

  it('undo is refused when a row the answer wrote was written since, and names the row', () => {
    const { id, alias } = setup();
    apply(id, [{ op: 'retract', statement: alias }]);
    restoreRetractedStatement(alias, 'someone else', 'test');
    retractStatement(alias, 'someone else again', 'test');
    expect(() => undo(id)).toThrow(`CHECK_UNDO_CHANGED: statements#${alias}`);
  });

  it('confirm and unsure are undone through the same path', () => {
    const { id } = setup();
    const before = state();
    confirmOption(id, 'confirm');
    undo(id);
    expectRestored(before);
    confirmOption(id, 'unsure');
    undo(id);
    expectRestored(before);
    expect(() => undo(id)).toThrow('CHECK_NOTHING_TO_UNDO');
  });
});

function closedRequest(): number {
  const id = addClarificationRequest(
    {
      requestType: 'correction_target',
      riskLevel: 'low',
      question: '示例？',
      context: '{}',
      sourceFragmentIds: JSON.stringify([fragment('示例另一段。')]),
    },
    'auditor',
  ).id;
  db()
    .prepare(`UPDATE clarification_requests SET status = 'resolved', resolved_at = '2000-01-04T00:00:00Z' WHERE id = ?`)
    .run(id);
  return id;
}
