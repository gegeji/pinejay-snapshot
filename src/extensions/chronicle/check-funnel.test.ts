import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { HostModelTurnRequest } from '../../shared/contracts/host-capabilities.js';
import { CheckFunnel, screenMaterial, type CheckSettings } from './check-funnel.js';
import { PROPOSE_PROMPT, REVIEW_PROMPT } from './check-funnel-prompts.js';
import { parsePlanSteps, planBasis } from './db/check-plan.js';
import { reopenCheckIssue, undoCheckAnswer } from './db/check-answers.js';
import { addSuspects, isTransientError, setAutofixMode, suspectRow, TIER_BACKLOG } from './db/check-suspects.js';
import { getWritableDb } from './db/connection.js';
import { nowIso } from './db/helpers.js';
import { addStatements } from './db/statements.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './db/test-support.js';

let testDir: string;
beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('check-funnel-'));
});
afterEach(() => teardownChronicleTestDb(testDir));

const db = () => getWritableDb();
const SETTINGS: CheckSettings = { dailyCalls: 600, autofixOff: false, autofixDaily: 30, reviewModel: 'review-model' };

function fragment(text: string, createdAt = '2000-01-03T00:00:00Z', date = '2000-01-03'): number {
  return Number(
    db()
      .prepare(`INSERT INTO fragments (raw_text, conversation_date, created_at) VALUES (?, ?, ?)`)
      .run(text, date, createdAt).lastInsertRowid,
  );
}
function entity(name: string): number {
  return Number(
    db()
      .prepare(
        `INSERT INTO entities (type, canonical_name, display_name, first_mentioned, last_updated) VALUES ('person', ?, ?, '2000-01-03', '2000-01-03')`,
      )
      .run(name, name).lastInsertRowid,
  );
}

type Answer = (req: HostModelTurnRequest) => unknown;

function funnel(
  answers: Record<string, Answer>,
  settings: Partial<CheckSettings> = {},
  draw = 0.5,
  now?: () => number,
) {
  const calls: HostModelTurnRequest[] = [];
  const f = new CheckFunnel({
    models: {
      structuredTurn: async (_group, req) => {
        calls.push(req);
        const answer = answers[req.label];
        if (!answer) throw new Error(`no answer for ${req.label}`);
        return answer(req);
      },
    },
    settings: () => ({ ...SETTINGS, ...settings }),
    random: () => draw,
    ...(now ? { now } : {}),
  });
  return { f, calls };
}

let made = 0;
function wrongHolder() {
  const f = fragment('我今天改完了第二章。');
  const topic = entity(`示例开题${++made}`);
  const [sid] = addStatements(
    [
      {
        fragment_id: f,
        excerpt: '我今天改完了第二章',
        subject_id: 1,
        kind: 'happened',
        content: '用户改完了第二章。',
        holder_id: topic,
      },
    ],
    'test',
    'test',
  ).ids;
  return { f, sid: sid!, topic };
}

function suspect(sid: number, f: number) {
  return addSuspects(db(), [
    { source: 'screen', tier: TIER_BACKLOG, fragmentId: f, statementIds: [sid], aspect: 'holder', note: '持有人不对' },
  ])[0]!;
}

const fixHolder = (sid: number) => () => ({
  verdict: 'fix',
  reason: '用户自述，持有人是用户本人。',
  steps: [{ op: 'rewrite', statement: sid, set: { holder_id: 1 } }],
});

describe('screening a fragment', () => {
  it('records only the statements it flags, covers the fragment and gives the model the names behind the words', async () => {
    const f = fragment('大表姐夫的三姐来了。');
    const kin = entity('示例甲');
    db()
      .prepare(`INSERT INTO entity_names (entity_id, name, kind, created_at) VALUES (?, '大表姐夫', 'address_term', ?)`)
      .run(kin, nowIso());
    const [ok, bad] = addStatements(
      [
        {
          fragment_id: f,
          excerpt: '大表姐夫的三姐来了',
          subject_id: kin,
          kind: 'happened',
          content: '示例甲的三姐来了。',
          holder_id: 1,
        },
        {
          fragment_id: f,
          excerpt: '三姐来了',
          subject_id: 1,
          kind: 'happened',
          content: '三姐昨天来了。',
          holder_id: 1,
        },
      ],
      'test',
      'test',
    ).ids;
    expect(screenMaterial(db(), f)!.text).toContain('大表姐夫');
    const { f: run } = funnel({
      'chronicle check screen': () => ({ ok_ids: [ok], suspects: [{ id: bad, aspect: 'time', note: '时间' }] }),
    });
    await run.claudeStep(db());
    const rows = db().prepare('SELECT statement_ids, source FROM check_suspects').all();
    expect(rows).toEqual([{ statement_ids: JSON.stringify([bad]), source: 'screen' }]);
    expect(db().prepare(`SELECT ok_count, suspect_count FROM check_coverage WHERE target_id = ?`).get(f)).toEqual({
      ok_count: 1,
      suspect_count: 1,
    });
  });

  it('retries a fragment whose answer leaves statements out instead of covering it', async () => {
    const { f } = wrongHolder();
    const { f: run } = funnel({ 'chronicle check screen': () => ({ ok_ids: [], suspects: [] }) });
    await run.claudeStep(db());
    expect(db().prepare(`SELECT attempts, checked_at FROM check_coverage WHERE target_id = ?`).get(f)).toEqual({
      attempts: 1,
      checked_at: null,
    });
  });

  it('makes no model call when the daily limit is zero', async () => {
    wrongHolder();
    const { f: run, calls } = funnel({}, { dailyCalls: 0 });
    await run.tick();
    expect(calls).toEqual([]);
  });
});

describe('a proposed fix', () => {
  it('is written by the change-plan engine once the other model agrees, and undone as one answer', async () => {
    const { f, sid, topic } = wrongHolder();
    const id = suspect(sid, f);
    const { f: run } = funnel({
      'chronicle check propose': fixHolder(sid),
      'chronicle check review': () => ({ agree: true, needs_user: false, reason: '原文是用户自述。' }),
    });
    await run.claudeStep(db());
    expect(suspectRow(db(), id)!.state).toBe('review');
    await run.reviewStep(db());
    const s = suspectRow(db(), id)!;
    expect(s.error).toBeNull();
    expect(s.state).toBe('fixed');
    const live = db()
      .prepare(`SELECT holder_id FROM statements WHERE fragment_id = ? AND retracted_at IS NULL`)
      .all(f) as Array<{ holder_id: number }>;
    expect(live).toEqual([{ holder_id: 1 }]);
    expect(db().prepare(`SELECT status FROM clarification_requests WHERE id = ?`).get(s.request_id)).toEqual({
      status: 'resolved',
    });
    undoCheckAnswer([String(s.request_id)], 'operator');
    expect(
      db().prepare(`SELECT holder_id FROM statements WHERE fragment_id = ? AND retracted_at IS NULL`).all(f),
    ).toEqual([{ holder_id: topic }]);
  });

  it('stays closed once the user undoes it, is not written again, and is asked only when the user reopens it', async () => {
    const { f, sid, topic } = wrongHolder();
    const id = suspect(sid, f);
    const { f: run } = funnel({
      'chronicle check propose': fixHolder(sid),
      'chronicle check review': () => ({ agree: true, needs_user: false, reason: '原文是用户自述。' }),
    });
    await run.claudeStep(db());
    await run.reviewStep(db());
    const requestId = suspectRow(db(), id)!.request_id!;
    expect(() => reopenCheckIssue([String(requestId)], 'panel:u')).toThrow('CHECK_NOT_REOPENABLE');
    undoCheckAnswer([String(requestId)], 'panel:u');
    const status = () => db().prepare('SELECT status FROM clarification_requests WHERE id = ?').get(requestId);
    expect(status()).toEqual({ status: 'dismissed' });
    expect(
      db()
        .prepare(
          `SELECT COUNT(*) AS n FROM audit_log WHERE table_name = 'clarification_requests' AND row_id = ? AND reason LIKE '%undid a system correction%'`,
        )
        .get(String(requestId)),
    ).toEqual({ n: 1 });
    const live = () =>
      db()
        .prepare(`SELECT id, holder_id FROM statements WHERE fragment_id = ? AND retracted_at IS NULL`)
        .all(f) as Array<{
        id: number;
        holder_id: number;
      }>;
    expect(live().map((r) => r.holder_id)).toEqual([topic]);
    expect(
      addSuspects(db(), [
        {
          source: 'screen',
          tier: TIER_BACKLOG,
          fragmentId: f,
          statementIds: [live()[0]!.id],
          aspect: 'holder',
          note: '持有人不对',
        },
      ]),
    ).toEqual([]);
    const sampled = addSuspects(db(), [
      {
        source: 'sample',
        rule: 'sample',
        tier: TIER_BACKLOG,
        fragmentId: f,
        statementIds: [live()[0]!.id],
        aspect: 'sample',
        note: '初筛判为正常，随机抽检',
      },
    ])[0]!;
    await run.claudeStep(db());
    expect(suspectRow(db(), sampled)!.state).toBe('cleared');
    expect(live().map((r) => r.holder_id)).toEqual([topic]);
    reopenCheckIssue([String(requestId)], 'panel:u');
    expect(status()).toEqual({ status: 'open' });
    expect(() => reopenCheckIssue([String(requestId)], 'panel:u')).toThrow('CHECK_ALREADY_OPEN');
  });

  it('waits at the first-batch gate and is written once the gate opens', async () => {
    setAutofixMode(db(), 'first_batch', 'operator', nowIso());
    const fixed: number[] = [];
    const { f: run } = funnel({
      'chronicle check propose': (req) => {
        const sid = Number(/#(\d+) 片段/.exec(req.prompt)![1]);
        return fixHolder(sid)();
      },
      'chronicle check review': () => ({ agree: true, needs_user: false, reason: '对' }),
    });
    for (let i = 0; i < 11; i++) {
      const { f, sid } = wrongHolder();
      const id = suspect(sid, f);
      await run.claudeStep(db());
      await run.reviewStep(db());
      fixed.push(id);
    }
    const states = fixed.map((id) => suspectRow(db(), id)!.state);
    expect(states.filter((s) => s === 'fixed')).toHaveLength(10);
    expect(states.at(-1)).toBe('held');
    setAutofixMode(db(), 'on', 'operator', nowIso());
    run.releaseHeld(db());
    expect(suspectRow(db(), fixed.at(-1)!)!.state).toBe('fixed');
  });

  it('is closed without a request when the other model finds the statement acceptable', async () => {
    const { f, sid } = wrongHolder();
    const id = suspect(sid, f);
    const { f: run } = funnel({
      'chronicle check propose': fixHolder(sid),
      'chronicle check review': () => ({ agree: false, needs_user: false, reason: '称呼已对应到档案里的人。' }),
    });
    await run.claudeStep(db());
    await run.reviewStep(db());
    expect(suspectRow(db(), id)).toMatchObject({ state: 'cleared', request_id: null });
    expect(db().prepare('SELECT COUNT(*) AS n FROM clarification_requests').get()).toEqual({ n: 0 });
  });

  it('becomes a request with a ready view when the models disagree on something the user must answer', async () => {
    const { f, sid } = wrongHolder();
    const id = suspect(sid, f);
    const { f: run } = funnel({
      'chronicle check propose': fixHolder(sid),
      'chronicle check review': () => ({ agree: false, needs_user: true, reason: '原文有两种读法。' }),
    });
    await run.claudeStep(db());
    await run.reviewStep(db());
    const s = suspectRow(db(), id)!;
    expect(s.state).toBe('asked');
    expect(db().prepare(`SELECT status FROM check_request_views WHERE request_id = ?`).get(s.request_id)).toEqual({
      status: 'ready',
    });
  });

  it('is asked, not written, when it touches a profile with a pending identity', async () => {
    const { f, sid, topic } = wrongHolder();
    const other = entity('示例丙');
    db()
      .prepare(
        `INSERT INTO entity_identity_links (entity_a, entity_b, status, reason, created_by, created_at) VALUES (?, ?, 'pending', 'x', 'test', ?)`,
      )
      .run(topic, other, nowIso());
    const id = suspect(sid, f);
    const { f: run, calls } = funnel({ 'chronicle check propose': fixHolder(sid) });
    await run.claudeStep(db());
    expect(suspectRow(db(), id)!.state).toBe('asked');
    expect(calls.map((c) => c.label)).toEqual(['chronicle check propose']);
  });
});

describe('a correction the user undid', () => {
  const agree = () => ({ agree: true, needs_user: false, reason: '原文支持。' });
  const applied = () =>
    db()
      .prepare(`SELECT COUNT(*) AS n FROM clarification_answers WHERE choice = 'autofix' AND state = 'applied'`)
      .get();

  async function fixedThenUndone(steps: unknown[], statementIds: number[], f: number) {
    const id = addSuspects(db(), [
      { source: 'screen', tier: TIER_BACKLOG, fragmentId: f, statementIds, aspect: 'content', note: '示例' },
    ])[0]!;
    const { f: run } = funnel({
      'chronicle check propose': () => ({ verdict: 'fix', reason: '原文支持这样改。', steps }),
      'chronicle check review': agree,
    });
    await run.claudeStep(db());
    await run.reviewStep(db());
    expect(suspectRow(db(), id)!.state).toBe('fixed');
    undoCheckAnswer([String(suspectRow(db(), id)!.request_id)], 'panel:u');
    expect(applied()).toEqual({ n: 0 });
  }

  function sampled(statementIds: number[], f: number) {
    return addSuspects(db(), [
      {
        source: 'sample',
        rule: 'sample',
        tier: TIER_BACKLOG,
        fragmentId: f,
        statementIds,
        aspect: 'sample',
        note: '初筛判为正常，随机抽检',
      },
    ])[0]!;
  }

  it('does not add back an alias the user took back', async () => {
    const f = fragment('示例戊听起来像示例午。');
    const person = entity('示例戊');
    const [sid] = addStatements(
      [
        {
          fragment_id: f,
          excerpt: '示例戊听起来像示例午',
          subject_id: person,
          kind: 'happened',
          content: '示例戊听起来像示例午。',
          holder_id: 1,
        },
      ],
      'test',
      'test',
    ).ids;
    const alias = {
      op: 'alias',
      entity: person,
      attribute: 'misheard_as',
      value: '示例午',
      fragment_id: f,
      excerpt: '示例午',
      content: '示例戊被听成示例午。',
      holder_id: 1,
    };
    await fixedThenUndone([alias], [sid!], f);
    const again = sampled([sid!], f);
    const { f: run } = funnel({
      'chronicle check propose': () => ({ verdict: 'fix', reason: '听成了示例午。', steps: [alias] }),
      'chronicle check review': agree,
    });
    await run.claudeStep(db());
    expect(suspectRow(db(), again)!.state).toBe('cleared');
    expect(applied()).toEqual({ n: 0 });
  });

  it('drops only the steps the user took back and sends the rest to the other model', async () => {
    const { f, sid } = wrongHolder();
    const [other] = addStatements(
      [
        {
          fragment_id: f,
          excerpt: '改完了第二章',
          subject_id: 1,
          kind: 'happened',
          content: '用户改完第二章。',
          holder_id: 1,
        },
      ],
      'test',
      'test',
    ).ids;
    await fixedThenUndone([{ op: 'rewrite', statement: sid, set: { holder_id: 1 } }], [sid], f);
    const again = sampled([sid, other!], f);
    const { f: run } = funnel({
      'chronicle check propose': () => ({
        verdict: 'fix',
        reason: '两处都要改。',
        steps: [
          { op: 'rewrite', statement: sid, set: { holder_id: 1 } },
          { op: 'rewrite', statement: other, set: { content: '用户今天改完了第二章。' } },
        ],
      }),
    });
    await run.claudeStep(db());
    const s = suspectRow(db(), again)!;
    expect(s.state).toBe('review');
    expect((JSON.parse(s.proposal!) as { steps: Array<{ statement: number }> }).steps.map((x) => x.statement)).toEqual([
      other,
    ]);
  });

  it('is not written from the first-batch gate either', async () => {
    const { f, sid, topic } = wrongHolder();
    const step = { op: 'rewrite', statement: sid, set: { holder_id: 1 } };
    await fixedThenUndone([step], [sid], f);
    const held = sampled([sid], f);
    const steps = parsePlanSteps([step]);
    db()
      .prepare(`UPDATE check_suspects SET state = 'held', proposal = ?, review = ? WHERE id = ?`)
      .run(
        JSON.stringify({ verdict: 'fix', reason: '示例', steps, basis: planBasis(db(), steps, null) }),
        JSON.stringify({ agree: true, reason: '示例', model: 'review-model' }),
        held,
      );
    const { f: run } = funnel({});
    run.releaseHeld(db());
    expect(suspectRow(db(), held)!.state).toBe('cleared');
    expect(applied()).toEqual({ n: 0 });
    expect(
      db().prepare(`SELECT holder_id FROM statements WHERE fragment_id = ? AND retracted_at IS NULL`).all(f),
    ).toEqual([{ holder_id: topic }]);
  });
});

describe('a question for the user', () => {
  it('is dropped when the other model settles it from the profiles, and asked only when both say so', async () => {
    const { f, sid } = wrongHolder();
    const settled = suspect(sid, f);
    const ask = () => ({ verdict: 'ask', reason: '原文没写实名。' });
    const { f: run } = funnel({
      'chronicle check propose': ask,
      'chronicle check ask gate': () => ({ needs_user: false, holds: true, reason: '叫法对得上。' }),
    });
    await run.claudeStep(db());
    await run.reviewStep(db());
    expect(suspectRow(db(), settled)).toMatchObject({ state: 'cleared', request_id: null });

    const second = wrongHolder();
    const needed = suspect(second.sid, second.f);
    const { f: run2 } = funnel({
      'chronicle check propose': ask,
      'chronicle check ask gate': () => ({ needs_user: true, holds: false, reason: '档案定不了。' }),
    });
    await run2.claudeStep(db());
    await run2.reviewStep(db());
    expect(suspectRow(db(), needed)!.state).toBe('asked');
  });

  it('follows the latest gate verdict after a second proposal still wants to ask', async () => {
    const { f, sid } = wrongHolder();
    const id = suspect(sid, f);
    const verdicts = [
      { needs_user: false, holds: false, reason: '档案能定，原句记错了。' },
      { needs_user: false, holds: true, reason: '称呼对得上，这句没错。' },
    ];
    const { f: run } = funnel({
      'chronicle check propose': () => ({ verdict: 'ask', reason: '原文没写实名。' }),
      'chronicle check ask gate': () => verdicts.shift(),
    });
    await run.claudeStep(db());
    await run.reviewStep(db());
    expect(suspectRow(db(), id)!.state).toBe('open');
    await run.claudeStep(db());
    await run.reviewStep(db());
    expect(suspectRow(db(), id)).toMatchObject({ state: 'cleared', request_id: null });
  });
});

describe('scanning an entity', () => {
  it('covers an entity only after every window of its statements was read', async () => {
    const f = fragment('示例乙的事。');
    const person = entity('示例乙');
    addStatements(
      Array.from({ length: 130 }, (_, i) => ({
        fragment_id: f,
        excerpt: '示例乙的事',
        subject_id: person,
        kind: 'fact',
        content: `示例乙的第 ${i} 件事。`,
        holder_id: 1,
      })),
      'test',
      'test',
    );
    const seen: number[] = [];
    const { f: run } = funnel({
      'chronicle check entity': (req) => {
        seen.push((req.prompt.match(/件事/g) ?? []).length);
        return { suspects: [] };
      },
    });
    await run.scanEntity(db(), { targetId: person, basis: 'b', tier: TIER_BACKLOG });
    expect(seen).toEqual([120, 30]);
    expect(
      db().prepare(`SELECT basis FROM check_coverage WHERE kind = 'entity' AND target_id = ?`).get(person),
    ).toEqual({ basis: 'b' });
  });
});

describe('what reaches the suspects table', () => {
  it('samples a statement the screen passed when the draw falls under the rate', async () => {
    const f = fragment('我今天写完了第三章。');
    const [sid] = addStatements(
      [
        {
          fragment_id: f,
          excerpt: '我今天写完了第三章',
          subject_id: 1,
          kind: 'happened',
          content: '用户写完了第三章。',
          holder_id: 1,
        },
      ],
      'test',
      'test',
    ).ids;
    const { f: run } = funnel({ 'chronicle check screen': () => ({ ok_ids: [sid], suspects: [] }) }, {}, 0.01);
    await run.claudeStep(db());
    expect(db().prepare('SELECT source, statement_ids FROM check_suspects').all()).toEqual([
      { source: 'sample', statement_ids: JSON.stringify([sid]) },
    ]);
  });

  it('writes what the rule scan finds into the same table', () => {
    const f = fragment('示例丙从五月做到三月。');
    const person = entity('示例丙');
    const [sid] = addStatements(
      [
        {
          fragment_id: f,
          excerpt: '示例丙从五月做到三月',
          subject_id: person,
          kind: 'fact',
          content: '示例丙从五月做到三月。',
          holder_id: 1,
        },
      ],
      'test',
      'test',
    ).ids;
    db().prepare(`UPDATE statements SET valid_from = '2000-05-01', valid_to = '2000-03-01' WHERE id = ?`).run(sid);
    const { f: run } = funnel({});
    run.runRules(db());
    expect(db().prepare('SELECT source, rule, statement_ids FROM check_suspects').all()).toEqual([
      { source: 'rule', rule: 'time', statement_ids: JSON.stringify([sid]) },
    ]);
  });
});

describe('the automatic correction switches', () => {
  async function agreed(settings: Partial<CheckSettings> = {}) {
    const { f, sid } = wrongHolder();
    const id = suspect(sid, f);
    const { f: run } = funnel(
      {
        'chronicle check propose': fixHolder(sid),
        'chronicle check review': () => ({ agree: true, needs_user: false, reason: '对' }),
      },
      settings,
    );
    await run.claudeStep(db());
    await run.reviewStep(db());
    return suspectRow(db(), id)!.state;
  }

  it('asks instead of writing when switched off in the environment or in the gate', async () => {
    expect(await agreed({ autofixOff: true })).toBe('asked');
    setAutofixMode(db(), 'off', 'operator', nowIso());
    expect(await agreed()).toBe('asked');
  });

  it('holds a fix once the daily limit is reached', async () => {
    setAutofixMode(db(), 'on', 'operator', nowIso());
    expect(await agreed({ autofixDaily: 1 })).toBe('fixed');
    expect(await agreed({ autofixDaily: 1 })).toBe('held');
  });
});

describe('the material around a suspect', () => {
  it('gives every stage the neighbouring fragments and the statements drawn from them, not a later conversation', async () => {
    const person = entity('示例甲');
    const before = fragment('示例甲发来几幅示例图。', '2000-01-03T00:00:00Z');
    addStatements(
      [
        {
          fragment_id: before,
          excerpt: '示例甲发来几幅示例图',
          subject_id: person,
          kind: 'happened',
          content: '示例甲发来几幅示例图。',
          holder_id: 1,
        },
      ],
      'test',
      'test',
    );
    const f = fragment('上一条发来的都是去年的。', '2000-01-03T00:05:00Z');
    const [sid] = addStatements(
      [
        {
          fragment_id: f,
          excerpt: '上一条发来的都是去年的',
          subject_id: person,
          kind: 'fact',
          content: '示例甲发来的几幅示例图都是去年的。',
          holder_id: 1,
        },
      ],
      'test',
      'test',
    ).ids;
    fragment('几年前的旧记录，同一批导入。', '2000-01-03T00:06:00Z', '1996-05-01');
    fragment('另一天的别的话题。', '2000-01-05T00:00:00Z');
    const occurrence = Number(
      db()
        .prepare(
          `INSERT INTO entities (type, canonical_name, display_name, first_mentioned, last_updated) VALUES ('occurrence', '示例聚会', '示例聚会', '2000-01-03', '2000-01-03')`,
        )
        .run().lastInsertRowid,
    );
    db().prepare('UPDATE statements SET occurrence_id = ? WHERE id = ?').run(occurrence, sid);
    const later = fragment('示例聚会那天下了雨。示例甲后来改了主意。', '2000-01-09T00:00:00Z');
    const [sameEvent, linked] = addStatements(
      [
        {
          fragment_id: later,
          excerpt: '示例聚会那天下了雨',
          subject_id: 1,
          kind: 'happened',
          content: '示例聚会那天下了雨。',
          holder_id: 1,
          occurrence_id: occurrence,
        },
        {
          fragment_id: later,
          excerpt: '示例甲后来改了主意',
          subject_id: person,
          kind: 'happened',
          content: '示例甲后来改了主意。',
          holder_id: 1,
        },
      ],
      'test',
      'test',
    ).ids;
    db()
      .prepare(
        `INSERT INTO statement_links (from_id, to_id, kind, created_by, created_at) VALUES (?, ?, 'retells', 'test', ?)`,
      )
      .run(linked, sid, nowIso());
    expect(sameEvent).toBeGreaterThan(0);
    const text = screenMaterial(db(), f)!.text;
    expect(text).toContain('内容：示例聚会那天下了雨。');
    expect(text).toContain('内容：示例甲后来改了主意。');
    expect(text).toContain('示例甲发来几幅示例图。');
    expect(text).toContain('内容：示例甲发来几幅示例图。');
    expect(text).not.toContain('另一天的别的话题');
    expect(text).not.toContain('几年前的旧记录');

    addSuspects(db(), [
      {
        source: 'screen',
        tier: TIER_BACKLOG,
        fragmentId: f,
        statementIds: [sid!],
        aspect: 'content',
        note: '原文没说是谁',
      },
    ]);
    const { f: run, calls } = funnel({
      'chronicle check propose': () => ({
        verdict: 'fix',
        reason: '原文只说上一条。',
        steps: [{ op: 'rewrite', statement: sid, set: { content: '上一条发来的都是去年的。' } }],
      }),
      'chronicle check review': () => ({ agree: false, needs_user: false, reason: '前文交代了是示例甲发的图。' }),
    });
    await run.claudeStep(db());
    await run.reviewStep(db());
    const [propose, review] = calls;
    for (const c of [propose!, review!]) {
      expect(c.prompt).toContain('### 前后片段');
      expect(c.prompt).toContain('示例甲发来几幅示例图。');
      expect(c.prompt).not.toContain('另一天的别的话题');
    }
    expect(propose!.prompt.startsWith(PROPOSE_PROMPT)).toBe(true);
    expect(review!.prompt.startsWith(REVIEW_PROMPT)).toBe(true);
    addSuspects(db(), [
      {
        source: 'screen',
        rule: 'second-look',
        tier: TIER_BACKLOG,
        fragmentId: f,
        statementIds: [sid!],
        aspect: 'holder',
        note: '谁说的',
      },
    ]);
    const { f: gate, calls: gateCalls } = funnel({
      'chronicle check propose': () => ({ verdict: 'ask', reason: '原文没写是谁。' }),
      'chronicle check ask gate': () => ({ needs_user: false, holds: true, reason: '前文交代了。' }),
    });
    await gate.claudeStep(db());
    await gate.reviewStep(db());
    const asked = gateCalls.find((c) => c.label === 'chronicle check ask gate')!;
    expect(asked.prompt).toContain('### 前后片段');
    expect(asked.prompt).toContain('示例甲发来几幅示例图。');
    expect(asked.prompt).toContain('内容：示例聚会那天下了雨。');
  });

  it('tells the proposer and the reviewer to keep resolved references and sound words over a misheard source', () => {
    for (const prompt of [PROPOSE_PROMPT, REVIEW_PROMPT]) {
      expect(prompt).toContain('不能改回代词或泛称，不能清空这样定下的日期');
      expect(prompt).toContain('不能改回原文的写法');
    }
  });
});

describe('a model channel that is unavailable', () => {
  it('puts the suspect back without counting an attempt and pauses the lane until the wait is over', async () => {
    const { f, sid } = wrongHolder();
    const id = suspect(sid, f);
    let now = Date.parse('2000-02-01T12:00:00Z');
    let limited = true;
    const { f: run, calls } = funnel(
      {
        'chronicle check propose': () => {
          if (limited)
            throw new Error(
              'chronicle check propose failed (rate_limit): API Error: Server is temporarily limiting requests',
            );
          return { verdict: 'fine', reason: '原文是用户自述。' };
        },
      },
      {},
      0.5,
      () => now,
    );
    await run.claudeStep(db());
    expect(suspectRow(db(), id)).toMatchObject({ state: 'open', attempts: 0 });
    await run.claudeStep(db());
    expect(calls).toHaveLength(1);
    limited = false;
    now += 6 * 60_000;
    await run.claudeStep(db());
    expect(suspectRow(db(), id)).toMatchObject({ state: 'cleared', attempts: 0 });
  });
});

describe('an error that is not about the model channel', () => {
  it('counts an attempt even when it quotes a number that looks like a status code', async () => {
    expect(isTransientError(new Error('plan step names statement 503, which the suspect does not cover'))).toBe(false);
    expect(isTransientError(new Error('screen left out statements 429,504'))).toBe(false);
    expect(isTransientError(new Error('request failed: HTTP 429'))).toBe(true);
    expect(isTransientError(new Error('503 Service Unavailable'))).toBe(true);
    expect(isTransientError(new Error('You have exceeded your quota for this period'))).toBe(true);
    expect(isTransientError(new Error('Credit balance is too low to access the API'))).toBe(true);
    const { f, sid } = wrongHolder();
    const id = suspect(sid, f);
    const { f: run, calls } = funnel({
      'chronicle check propose': () => {
        throw new Error('plan step names statement 503, which the suspect does not cover');
      },
    });
    await run.claudeStep(db());
    expect(suspectRow(db(), id)).toMatchObject({ state: 'open', attempts: 1 });
    expect(suspectRow(db(), id)!.next_try_at).not.toBeNull();
    await run.claudeStep(db());
    expect(calls.filter((c) => c.label === 'chronicle check propose')).toHaveLength(1);
  });
});

describe('the order of the backlog', () => {
  it('interleaves entity scans with fragment screening instead of waiting for every fragment', async () => {
    const person = entity('示例戊');
    for (let i = 0; i < 6; i++) {
      const f = fragment(`示例戊做了第 ${i} 件事。`, `2000-01-0${i + 1}T00:00:00Z`);
      addStatements(
        [
          {
            fragment_id: f,
            excerpt: `第 ${i} 件事`,
            subject_id: person,
            kind: 'happened',
            content: `示例戊做了第 ${i} 件事。`,
            holder_id: 1,
          },
        ],
        'test',
        'test',
      );
    }
    const { f: run, calls } = funnel(
      {
        'chronicle check screen': (req) => ({
          ok_ids: [...req.prompt.matchAll(/"id":(\d+)/g)].map((m) => Number(m[1])),
          suspects: [],
        }),
        'chronicle check entity': () => ({ suspects: [] }),
      },
      {},
      0.5,
      () => Date.parse('2000-02-01T12:00:00Z'),
    );
    for (let i = 0; i < 6; i++) await run.claudeStep(db());
    const labels = calls.map((c) => c.label);
    expect(labels.indexOf('chronicle check entity')).toBeGreaterThan(-1);
    expect(labels.indexOf('chronicle check entity')).toBeLessThan(labels.lastIndexOf('chronicle check screen'));
  });
});

describe('the question a request asks', () => {
  async function askedAfterDisagreement(question?: string) {
    const { f, sid } = wrongHolder();
    const id = addSuspects(db(), [
      {
        source: 'rule',
        rule: `legacy_request:${sid}`,
        tier: TIER_BACKLOG,
        fragmentId: f,
        statementIds: [sid],
        aspect: 'content',
        note: '这条可能有误。甲模型认为内容与原文不符；乙模型认为持有人不符。这条要怎么改？',
      },
    ])[0]!;
    const { f: run } = funnel({
      'chronicle check propose': () => ({ ...fixHolder(sid)(), ...(question ? { question } : {}) }),
      'chronicle check review': () => ({ agree: false, needs_user: true, reason: '原文有两种读法。' }),
    });
    await run.claudeStep(db());
    await run.reviewStep(db());
    const s = suspectRow(db(), id)!;
    const request = db().prepare('SELECT question FROM clarification_requests WHERE id = ?').get(s.request_id) as {
      question: string;
    };
    const view = JSON.stringify(
      db().prepare('SELECT * FROM check_request_views WHERE request_id = ?').get(s.request_id),
    );
    return { question: request.question, view };
  }

  it("uses the proposer's question for the user, never the suspect's note", async () => {
    const asked = await askedAfterDisagreement('改完第二章这件事，是你自己说的吗？');
    expect(asked.question).toBe('改完第二章这件事，是你自己说的吗？');
    expect(asked.view).toContain('改完第二章这件事，是你自己说的吗？');
    expect(asked.view).not.toContain('模型认为');
    const fallback = await askedAfterDisagreement();
    expect(fallback.question).toBe('这条记录对吗？「用户改完了第二章。」');
    expect(fallback.view).not.toContain('模型认为');
  });
});
