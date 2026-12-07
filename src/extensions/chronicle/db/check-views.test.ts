import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  answerCheckIssue,
  answerRevision,
  applyCheckAnswerDraft,
  requestRow,
  undoCheckAnswer,
} from './check-answers.js';
import { effectiveView, inlineAnswers } from './check-template-view.js';
import {
  checkAssistantLogs,
  checkView,
  proposeCheckView,
  storeHostCheckView,
  recordCheckAssistantLog,
  settleCheckCategory,
  settleCheckSideFinding,
} from './check-views.js';
import { clarificationList } from './clarification-list.js';
import { getReadonlyDb, getWritableDb } from './connection.js';
import { applyReadOp } from './dispatch.js';
import { addStatements, retractStatement } from './statements.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';

let testDir: string;
beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('check-views-'));
});
afterEach(() => teardownChronicleTestDb(testDir));

const db = () => getWritableDb();
const TEXT = '示例甲说示例乙是他表妹。大家叫示例乙阿乙。示例乙在示例社。';
let op = 0;
const opId = () => `op-view-${String(++op).padStart(4, '0')}`;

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
function setup() {
  const f = fragment();
  const outside = fragment('示例丙在别处。');
  n += 1;
  const a = entity(`示例甲${n}`);
  const b = entity(`示例乙${n}`);
  const c = entity(`示例丙${n}`);
  const club = entity(`示例社${n}`, 'group');
  const [sid, alias, far] = addStatements(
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
  ).ids as [number, number, number];
  const id = Number(
    db()
      .prepare(
        `INSERT INTO clarification_requests
           (request_type, risk_level, status, question, context, source_fragment_ids, related_entity_ids,
            created_at, asked_count)
         VALUES ('correction_target', 'medium', 'asked', '这条陈述可能有误', ?, ?, ?, '2000-01-04T00:00:00Z', 1)`,
      )
      .run(JSON.stringify({ statement_id: sid }), JSON.stringify([f]), JSON.stringify([a, b])).lastInsertRowid,
  );
  return { id, f, outside, a, b, c, club, sid, alias, far };
}

function propose(id: number, view: unknown) {
  const checked = storeHostCheckView(db(), requestRow(db(), id), view as Record<string, unknown>, 'test-model');
  const options = checked.blocks.flatMap((b) =>
    b.kind === 'choice' ? b.options.map((o) => ({ id: o.id, confirmable: o.confirmable, error: o.error })) : [],
  );
  return { requestId: id, status: 'ready', options, dropped: checked.dropped };
}

function simpleView(s: ReturnType<typeof setup>) {
  return {
    category: 'wrong_holder',
    object_title: '示例乙是示例甲的表妹',
    tendency: '系统倾向：这是用户自己的说法',
    blocks: [
      { kind: 'question', text: '这句是谁说的？' },
      {
        kind: 'choice',
        id: 'main',
        recommended: 'a',
        options: [
          {
            id: 'a',
            label: '我自己说的',
            consequence: '说话人改成我',
            steps: [{ op: 'rewrite', statement: s.sid, set: { holder_id: 1 } }],
          },
          { id: 'b', label: '撤回别处的陈述', consequence: '越界', steps: [{ op: 'retract', statement: s.far }] },
          { id: 'c', label: '我也不清楚', consequence: '不再问', steps: [{ op: 'close', how: 'unknown' }] },
        ],
      },
    ],
  };
}

describe('check request views', () => {
  it('drops unknown blocks, model change lists and unfounded recommendations, and dry-runs every option', () => {
    const s = setup();
    const merged = entity('已并入的示例');
    db().prepare('UPDATE entities SET merged_into = ? WHERE id = ?').run(s.a, merged);
    const out = propose(s.id, {
      category: 'who',
      object_title: '示例乙',
      tendency: '系统倾向：示例甲',
      blocks: [
        { kind: 'banner', text: '任意 HTML' },
        { kind: 'change-list', option: 'a', lines: [{ kind: 'add', text: '模型自己写的' }] },
        { kind: 'question', text: '这句是谁说的？' },
        {
          kind: 'choice',
          id: 'main',
          recommended: 'a',
          options: [
            { id: 'a', label: '确认', consequence: '保留原陈述', steps: [{ op: 'confirm', statement: s.sid }] },
            { id: 'b', label: '越界', consequence: '撤回别处的陈述', steps: [{ op: 'retract', statement: s.far }] },
            { id: 'c', label: '挑一个人', consequence: '从推荐里选', opens: 'who' },
            { id: 'd', label: '没有计划', consequence: '什么也不做' },
          ],
        },
        {
          kind: 'entity-picker',
          id: 'who',
          types: ['person'],
          recommended: [
            { entity_id: s.a, reason: '原文点名', evidence: [{ fragment_id: s.f, quote: '示例甲说示例乙' }] },
            { entity_id: s.b, reason: '没有依据' },
            { entity_id: s.c, reason: '引文对不上', evidence: [{ fragment_id: s.f, quote: '原文里没有这句' }] },
            { entity_id: merged, reason: '已合并', evidence: [{ fragment_id: s.f, quote: '示例甲说' }] },
            { entity_id: s.club, reason: '类型不对', evidence: [{ fragment_id: s.f, quote: '示例社' }] },
          ],
        },
      ],
    });
    expect(out.status).toBe('ready');
    const view = checkView(db(), s.id)!;
    expect(view.status).toBe('ready');
    expect(view.blocks.map((b) => b.kind)).toEqual(['question', 'choice', 'entity-picker', 'change-list']);
    const choice = view.blocks.find((b) => b.kind === 'choice')!;
    if (choice.kind !== 'choice') throw new Error('no choice');
    expect(choice.options.map((o) => [o.id, o.confirmable])).toEqual([
      ['a', true],
      ['b', false],
      ['c', false],
    ]);
    expect(choice.options[1]!.error).toMatch(/not one this request is about/);
    expect(choice.options[2]).toMatchObject({ opens: 'who', error: 'CHECK_OPTION_NEEDS_INPUT' });
    const picker = view.blocks.find((b) => b.kind === 'entity-picker');
    if (picker?.kind !== 'entity-picker') throw new Error('no picker');
    expect(picker.recommended.map((r) => r.entity.id)).toEqual([s.a]);
    const lines = view.blocks.find((b) => b.kind === 'change-list');
    expect(lines).toMatchObject({ kind: 'change-list', option: 'a', lines: [{ kind: 'confirm' }] });
    const why = view.dropped.map((d) => d.why).join('\n');
    expect(why).toMatch(/unknown block kind/);
    expect(why).toMatch(/change lists come from the Host/);
    expect(why).toMatch(/needs steps or opens/);
    expect(why).toMatch(/needs a reason and a fragment quote/);
    expect(why).toMatch(/was merged into/);
    expect(why).toMatch(/is a group/);
    expect(db().prepare('SELECT COUNT(*) AS n FROM statements WHERE retracted_at IS NOT NULL').get()).toEqual({ n: 0 });
  });

  it('writes a chosen option through the change-plan engine and undoes it', () => {
    const s = setup();
    propose(s.id, simpleView(s));
    expect(() =>
      answerCheckIssue(
        [
          String(s.id),
          answerRevision(db(), s.id)!,
          JSON.stringify({ kind: 'option', source: 'generated', option: 'b' }),
          opId(),
        ],
        'panel:test',
      ),
    ).toThrow('CHECK_OPTION_NOT_CONFIRMABLE');
    const chosen = JSON.parse(
      answerCheckIssue(
        [
          String(s.id),
          answerRevision(db(), s.id)!,
          JSON.stringify({ kind: 'option', source: 'generated', option: 'a' }),
          opId(),
        ],
        'panel:test',
      ).message,
    );
    expect(chosen).toMatchObject({ state: 'preview', lines: [{ kind: 'rewrite' }] });
    expect(db().prepare('SELECT retracted_at FROM statements WHERE id = ?').get(s.sid)).toEqual({ retracted_at: null });
    applyCheckAnswerDraft([String(s.id), String(chosen.answerId)], 'panel:test');
    const rewritten = db()
      .prepare('SELECT id, holder_id FROM statements WHERE fragment_id = ? AND retracted_at IS NULL AND content = ?')
      .get(s.f, '示例乙是示例甲的表妹。') as { id: number; holder_id: number };
    expect(rewritten.holder_id).toBe(1);
    expect(db().prepare('SELECT status FROM clarification_requests WHERE id = ?').get(s.id)).toEqual({
      status: 'resolved',
    });
    undoCheckAnswer([String(s.id)], 'panel:test');
    expect(db().prepare('SELECT retracted_at FROM statements WHERE id = ?').get(s.sid)).toEqual({ retracted_at: null });
    expect(
      db().prepare('SELECT retracted_at IS NOT NULL AS gone FROM statements WHERE id = ?').get(rewritten.id),
    ).toEqual({ gone: 1 });
  });

  it('refuses an option once the data under the view changed', () => {
    const s = setup();
    propose(s.id, simpleView(s));
    retractStatement(s.alias, 'test', 'test');
    expect(() =>
      answerCheckIssue(
        [
          String(s.id),
          answerRevision(db(), s.id)!,
          JSON.stringify({ kind: 'option', source: 'generated', option: 'a' }),
          opId(),
        ],
        'panel:test',
      ),
    ).toThrow('CHECK_VIEW_STALE');
  });

  it('puts the view tendency on the list and files custom categories under other with a count', () => {
    const s = setup();
    const t = setup();
    propose(s.id, simpleView(s));
    for (const id of [t.id])
      propose(id, {
        ...simpleView(t),
        category: 'other',
        custom_label: '称呼对不上',
        custom_reason: '问的是一个称呼指谁',
        tendency: '系统没把握：可能是转写错误',
      });
    const list = clarificationList({ segment: 'decide', limit: 10 }, db());
    const holder = list.groups.find((g) => g.category === 'wrong_holder')!;
    expect(holder.rows[0]).toMatchObject({
      id: s.id,
      title: { kind: 'text', text: '示例乙是示例甲的表妹' },
      lean: { kind: 'view', text: '系统倾向：这是用户自己的说法' },
    });
    const other = list.groups.find((g) => g.category === 'other')!;
    expect(other.customLabels).toEqual([{ label: '称呼对不上', total: 1 }]);
    expect(other.rows[0]).toMatchObject({ id: t.id, customLabel: '称呼对不上', lean: { kind: 'view' } });
  });
});

const choose = (id: number, choice: unknown) =>
  JSON.parse(
    answerCheckIssue([String(id), answerRevision(db(), id)!, JSON.stringify(choice), opId()], 'panel:test').message,
  );

describe('the view the page shows', () => {
  it('is the template until a generated view is ready, and the template again with a notice once it is stale', () => {
    const s = setup();
    expect(effectiveView(db(), requestRow(db(), s.id))).toMatchObject({ source: 'template', fallback: 'none' });
    const reader = getReadonlyDb();
    const read = effectiveView(reader, requestRow(reader, s.id));
    expect(
      read.blocks.filter((b) => b.kind === 'change-list').map((b) => b.kind === 'change-list' && b.lines[0]!.kind),
    ).toEqual(['confirm', 'retract', 'close']);
    expect(effectiveView(db(), requestRow(db(), s.id))).toMatchObject({ source: 'template', fallback: 'none' });
    propose(s.id, simpleView(s));
    expect(effectiveView(db(), requestRow(db(), s.id))).toMatchObject({ source: 'generated', fallback: null });
    retractStatement(s.alias, 'test', 'test');
    const stale = effectiveView(db(), requestRow(db(), s.id));
    expect(stale).toMatchObject({ source: 'template', fallback: 'stale' });
    expect(choose(s.id, { kind: 'option', source: 'template', option: 'confirm' }).state).toBe('preview');
  });

  it('a pick with a target becomes a plan; without one it goes to the check assistant with the names', () => {
    const s = setup();
    const picker = (id: string, target: boolean) => ({
      kind: 'entity-picker',
      id,
      types: ['person'],
      multiple: true,
      ...(target ? { role: 'holder', statements: [s.sid, s.far] } : {}),
      recommended: [{ entity_id: s.a, reason: '原文点名', evidence: [{ fragment_id: s.f, quote: '示例甲说示例乙' }] }],
    });
    propose(s.id, {
      category: 'wrong_holder',
      object_title: '示例乙是示例甲的表妹',
      blocks: [
        { kind: 'question', text: '这句是谁说的？' },
        {
          kind: 'choice',
          id: 'main',
          options: [
            { id: 'a', label: '别人', consequence: '挑一个人', opens: 'who' },
            { id: 'b', label: '说不清', consequence: '挑几个人', opens: 'loose' },
          ],
        },
        picker('who', true),
        picker('loose', false),
      ],
    });
    const view = checkView(db(), s.id)!;
    const who = view.blocks.find((b) => b.kind === 'entity-picker' && b.id === 'who');
    expect(who).toMatchObject({ target: { role: 'holder', statements: [s.sid] } });
    const picked = choose(s.id, { kind: 'pick', source: 'generated', block: 'who', picks: [{ id: s.c }] });
    expect(picked).toMatchObject({ state: 'preview', lines: [{ kind: 'rewrite' }] });
    const two = choose(s.id, {
      kind: 'pick',
      source: 'generated',
      block: 'who',
      picks: [{ id: s.c }, { new: { name: '示例新人', type: 'person' } }],
    });
    expect(two.lines.map((l: { kind: string }) => l.kind)).toEqual(['create', 'rewrite', 'add']);
    expect(() => choose(s.id, { kind: 'pick', source: 'generated', block: 'who', picks: [{ id: s.club }] })).toThrow(
      'CHECK_BAD_PICK',
    );
    const loose = choose(s.id, {
      kind: 'pick',
      source: 'generated',
      block: 'loose',
      picks: [{ id: s.a }, { id: s.c }],
    });
    expect(loose.state).toBe('assistant');
    expect(loose.say).toContain(`示例甲${n}（#${s.a}）、示例丙${n}（#${s.c}）`);
  });

  it('a table the model laid out is filled in on the page and the Host turns it into rewrites', () => {
    const s = setup();
    propose(s.id, {
      category: 'wrong_holder',
      blocks: [
        { kind: 'choice', id: 'main', options: [{ id: 'a', label: '逐条', consequence: '逐条定', opens: 'rows' }] },
        {
          kind: 'per-statement',
          id: 'rows',
          role: 'holder',
          rows: [
            {
              statement_id: s.sid,
              candidates: [{ entity_id: s.a }, { new: { key: 'new0', type: 'person', name: '示例新人' } }],
            },
          ],
        },
      ],
    });
    const shown = choose(s.id, { kind: 'rows', source: 'generated', block: 'rows', picks: { [s.sid]: 'new0' } });
    expect(shown.lines.map((l: { kind: string }) => l.kind)).toEqual(['create', 'rewrite']);
    expect(() =>
      choose(s.id, { kind: 'rows', source: 'generated', block: 'rows', picks: { [s.sid]: 'retract' } }),
    ).toThrow('CHECK_BAD_PICK');
  });
});

describe('views from the check assistant', () => {
  const assist = (id: number, view: unknown) =>
    JSON.parse(proposeCheckView([String(id), JSON.stringify(view), 'sess-assist', 'assistant'], '核对助手').message);

  it('replaces the view of a request that was never handed out, and marks it as the assistant model', () => {
    const s = setup();
    expect(checkView(db(), s.id)).toBeNull();
    const out = assist(s.id, simpleView(s));
    expect(out.options).toEqual([
      { id: 'a', confirmable: true, error: null },
      { id: 'b', confirmable: false, error: expect.stringContaining('CHECK_PLAN') },
      { id: 'c', confirmable: true, error: null },
    ]);
    const view = checkView(db(), s.id)!;
    expect(view).toMatchObject({ status: 'ready', model: 'claude-opus-5-5' });
    expect(effectiveView(db(), requestRow(db(), s.id)).source).toBe('generated');
  });

  it('leaves the view alone when it cannot make one, and refuses a request already handled', () => {
    const s = setup();
    propose(s.id, simpleView(s));
    const before = checkView(db(), s.id)!.generatedAt;
    expect(assist(s.id, { unable: '缺一句原话' })).toMatchObject({ status: 'unchanged', error: '缺一句原话' });
    expect(checkView(db(), s.id)).toMatchObject({ status: 'ready', generatedAt: before });
    db().prepare(`UPDATE clarification_requests SET status = 'resolved' WHERE id = ?`).run(s.id);
    expect(() => assist(s.id, simpleView(s))).toThrow('CHECK_ALREADY_HANDLED');
  });

  it("keeps an option's quote of the user only from the assistant, and dry-runs answer steps with it", () => {
    const s = setup();
    const said = '示例乙其实是示例甲的堂妹';
    const view = {
      category: 'other',
      blocks: [
        {
          kind: 'choice',
          id: 'main',
          options: [
            {
              id: 'a',
              label: '按你说的记',
              consequence: '新增一条',
              answer: said,
              steps: [
                {
                  op: 'add',
                  statement: {
                    fragment_id: 'answer',
                    excerpt: '示例乙其实是示例甲的堂妹',
                    subject_id: s.b,
                    kind: 'fact',
                    content: '示例乙是示例甲的堂妹。',
                    holder_id: 1,
                  },
                },
              ],
            },
          ],
        },
      ],
    };
    expect(assist(s.id, view).options).toEqual([{ id: 'a', confirmable: true, error: null }]);
    const fromRun = propose(s.id, view);
    expect(fromRun.options[0].confirmable).toBe(false);
    expect(fromRun.dropped).toEqual(expect.arrayContaining([expect.objectContaining({ what: 'option a answer' })]));
  });

  it('keeps the conversation of an ended session once, with an audit row', () => {
    const s = setup();
    const turns = [
      { role: 'user', text: '伯婆也算他们家的', at: '2000-01-05T00:00:00Z' },
      { role: 'assistant', text: '好。成员加上伯婆。', at: '2000-01-05T00:00:10Z' },
      { role: 'system', text: '不记', at: '' },
    ];
    const first = JSON.parse(
      recordCheckAssistantLog([String(s.id), 'sess-a', '确认写入', JSON.stringify(turns)], 'host').message,
    );
    expect(first.recorded).toBe(true);
    const again = JSON.parse(recordCheckAssistantLog([String(s.id), 'sess-a', '确认写入', '[]'], 'host').message);
    expect(again).toMatchObject({ recorded: false, logId: first.logId });
    expect(checkAssistantLogs(db(), s.id)).toEqual([
      expect.objectContaining({ sessionId: 'sess-a', reason: '确认写入', turns: turns.slice(0, 2) }),
    ]);
    expect(db().prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE table_name = 'check_assistant_logs'`).get()).toEqual(
      { n: 1 },
    );
  });
});

describe('side findings', () => {
  it('opens a separate request for a finding or sets it aside, once, with an audit row', () => {
    const s = setup();
    propose(s.id, {
      ...simpleView(s),
      blocks: [
        ...simpleView(s).blocks,
        { kind: 'side-finding', title: '可能是同一个人', detail: '两份档案名字相近', entity_ids: [s.a, s.b] },
        { kind: 'side-finding', title: '别的问题', detail: '顺带看到的' },
      ],
    });
    const opened = JSON.parse(settleCheckSideFinding([String(s.id), '0', 'open'], 'panel:test').message);
    expect(opened.requestId).toBeGreaterThan(s.id);
    expect(
      db().prepare('SELECT request_type, question FROM clarification_requests WHERE id = ?').get(opened.requestId),
    ).toEqual({
      request_type: 'entity_merge',
      question: '可能是同一个人',
    });
    expect(JSON.parse(settleCheckSideFinding([String(s.id), '0', 'ignore'], 'panel:test').message)).toMatchObject({
      action: 'open',
      requestId: opened.requestId,
    });
    settleCheckSideFinding([String(s.id), '1', 'ignore'], 'panel:test');
    const sides = checkView(db(), s.id)!.blocks.filter((b) => b.kind === 'side-finding');
    expect(sides.map((b) => (b.kind === 'side-finding' ? b.settled?.action : null))).toEqual(['open', 'ignore']);
    expect(sides[0]!.kind === 'side-finding' && sides[0]!.entities[0]!.statements).toBe(1);
    expect(() => settleCheckSideFinding([String(s.id), '5', 'ignore'], 'panel:test')).toThrow('CHECK_NO_SUCH_FINDING');
    expect(db().prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE table_name = 'check_side_findings'`).get()).toEqual({
      n: 2,
    });
  });
});

describe('custom categories', () => {
  function customView(s: ReturnType<typeof setup>, label: string) {
    return { ...simpleView(s), category: 'other', custom_label: label, custom_reason: '不属于现有类别' };
  }

  it('a promoted category gets a group of its own; a merged one goes under the fixed category, later views too', () => {
    const [s, t, u] = [setup(), setup(), setup()];
    propose(s.id, customView(s, '称呼对不上'));
    propose(t.id, customView(t, '称呼对不上'));
    propose(u.id, customView(u, '时间先后'));
    expect(() => settleCheckCategory(['没有的类', 'promote'], 'panel:test')).toThrow('CHECK_NO_SUCH_CATEGORY');
    settleCheckCategory(['称呼对不上', 'promote'], 'panel:test');
    expect(JSON.parse(settleCheckCategory(['称呼对不上', 'promote'], 'panel:test').message).changed).toBe(false);
    let list = clarificationList({ segment: 'decide', limit: 10 }, db());
    const own = list.groups.find((g) => g.label === '称呼对不上')!;
    expect(own).toMatchObject({ category: 'other', total: 2 });
    expect(list.groups.at(-1)).toMatchObject({
      category: 'other',
      total: 1,
      customLabels: [{ label: '时间先后', total: 1 }],
    });
    const page = clarificationList({ segment: 'decide', category: 'other', label: '称呼对不上', limit: 10 }, db());
    expect(page.groups.map((g) => g.rows.length)).toEqual([2]);

    expect(() => settleCheckCategory(['时间先后', 'merge', 'other'], 'panel:test')).toThrow(/category must be/);
    settleCheckCategory(['时间先后', 'merge', 'date'], 'panel:test');
    list = clarificationList({ segment: 'decide', limit: 10 }, db());
    expect(list.groups.find((g) => g.category === 'date')!.rows.map((r) => r.id)).toEqual([u.id]);
    expect(checkView(db(), u.id)).toMatchObject({ category: 'date', customLabel: null });
    const v = setup();
    propose(v.id, customView(v, '时间先后'));
    expect(checkView(db(), v.id)).toMatchObject({ category: 'date', customLabel: null });
    expect(
      db().prepare(`SELECT row_id FROM audit_log WHERE table_name = 'check_categories' ORDER BY id`).all(),
    ).toEqual([{ row_id: '称呼对不上' }, { row_id: '时间先后' }]);
  });
});

describe('searching the list', () => {
  it('narrows by object title, question and names, still grouped, and leaves the counts alone', () => {
    const s = setup();
    const t = setup();
    propose(s.id, { ...simpleView(s), object_title: '八月的老师' });
    const search = (q: string) => clarificationList({ segment: 'decide', limit: 10, q }, db());
    expect(search('老师').groups.flatMap((g) => g.rows.map((r) => r.id))).toEqual([s.id]);
    expect(
      search('可能有误')
        .groups.flatMap((g) => g.rows.map((r) => r.id))
        .sort(),
    ).toEqual([s.id, t.id].sort());
    expect(search(`示例甲${n}`).groups.flatMap((g) => g.rows.map((r) => r.id))).toEqual([t.id]);
    expect(search('没有这个人').groups).toEqual([]);
    expect(search('没有这个人')).toMatchObject({ q: '没有这个人', counts: { decide: 2 } });
  });
});

describe('entity search across types', () => {
  it('matches names, aliases and recorded names across types, labels the type and skips merged profiles', () => {
    const teacher = entity('唐老师');
    const group = entity('唐家', 'group');
    const event = entity('唐老师的课', 'occurrence');
    const merged = entity('唐老师（重复）');
    db().prepare('UPDATE entities SET merged_into = ? WHERE id = ?').run(teacher, merged);
    const other = entity('示例炜');
    db()
      .prepare(
        `INSERT INTO entity_names (entity_id, name, kind, created_at) VALUES (?, '唐先生', 'address_term', '2000-01-03T00:00:00Z')`,
      )
      .run(other);
    const search = (q: string) => {
      const res = applyReadOp({ op: 'list-entities', argv: ['--type', 'any', '--q', q] });
      if (!res.ok) throw new Error(res.error);
      return res.payload as { columns: string[]; rows: Array<{ id: number; type_label: string }> };
    };
    const found = search('唐');
    expect(found.columns).toContain('type_label');
    expect(new Map(found.rows.map((r) => [r.id, r.type_label]))).toEqual(
      new Map([
        [teacher, '人物'],
        [group, '集合'],
        [event, '事件'],
        [other, '人物'],
      ]),
    );
    expect(search('唐先生').rows.map((r) => r.id)).toEqual([other]);
  });
});

describe('answering a generated view in place', () => {
  const inline = (id: number) => inlineAnswers(db(), requestRow(db(), id));
  const view = (options: unknown[]) => ({
    category: 'unsupported',
    object_title: '示例乙是示例甲的表妹',
    blocks: [
      { kind: 'question', text: '这条对吗？' },
      { kind: 'choice', id: 'main', options },
    ],
  });
  const yes = (sid: number) => ({
    id: 'k',
    label: '对',
    consequence: '保留',
    steps: [{ op: 'confirm', statement: sid }],
  });
  const no = (sid: number) => ({
    id: 'x',
    label: '不对',
    consequence: '撤回',
    steps: [{ op: 'retract', statement: sid }],
  });
  const unsure = { id: 'u', label: '不知道', consequence: '不再问', steps: [{ op: 'close', how: 'unknown' }] };

  it('maps confirm and retract of the same statement, and close, by their steps', () => {
    const s = setup();
    propose(s.id, view([no(s.sid), unsure, yes(s.sid)]));
    expect(inline(s.id)).toEqual({
      source: 'generated',
      revision: answerRevision(db(), s.id),
      yes: 'k',
      no: 'x',
      unsure: 'u',
      question: '这条对吗？',
    });
  });

  it('gives nothing once the generated view is stale, though the page falls back to the template', () => {
    const s = setup();
    propose(s.id, view([yes(s.sid), no(s.sid), unsure]));
    expect(inline(s.id)).not.toBeNull();
    retractStatement(s.alias, 'test', 'test');
    expect(checkView(db(), s.id)!.status).toBe('stale');
    expect(inline(s.id)).toBeNull();
  });
});
