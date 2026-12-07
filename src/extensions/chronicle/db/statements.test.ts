import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { getWritableDb } from './connection.js';
import { applyReadOp, applyWriteOp } from './dispatch.js';
import { applyMigrations } from './schema.js';
import {
  addIdentityLink,
  addStatements,
  endedBy,
  markFragmentNothingToRecord,
  queryStatements,
  resolveIdentityLink,
  restoreRetractedStatement,
  retractStatement,
  rankAsOfSql,
  setStatementRank,
  STATEMENT_ATTRIBUTES,
  statementValueKey,
  statementValuesDiffer,
  USER_ENTITY_ID,
} from './statements.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';

let testDir: string;

beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('statements-'));
});

afterEach(() => {
  teardownChronicleTestDb(testDir);
});

function fragment(text: string, date = '2000-01-03'): number {
  const info = getWritableDb()
    .prepare(`INSERT INTO fragments (raw_text, conversation_date, created_at) VALUES (?, ?, '2000-01-03T00:00:00Z')`)
    .run(text, date);
  return Number(info.lastInsertRowid);
}

function entity(name: string, type = 'person'): number {
  const info = getWritableDb()
    .prepare(
      `INSERT INTO entities (type, canonical_name, display_name, first_mentioned, last_updated)
       VALUES (?, ?, ?, '2000-01-03', '2000-01-03')`,
    )
    .run(type, name, name);
  return Number(info.lastInsertRowid);
}

function count(sql: string, ...params: unknown[]): number {
  return (
    getWritableDb()
      .prepare(sql)
      .get(...params) as { n: number }
  ).n;
}

const TEXT = '示例甲说，她也觉得今年好像活动安排不是特别好。她周末是学绘画的。';

describe('addStatements', () => {
  it('locates the excerpt, takes said_at from the fragment and marks the fragment extracted', () => {
    const f = fragment(TEXT);
    const deng = entity('示例甲');
    const r = addStatements(
      [
        {
          fragment_id: f,
          excerpt: '她也觉得今年好像活动安排不是特别好',
          subject_id: deng,
          subject_as: '她',
          kind: 'view',
          content: '示例甲认为今年活动安排不太好。',
          holder_id: deng,
          hedged: true,
          valid_from: '2026',
        },
        {
          fragment_id: f,
          excerpt: '她周末是学绘画的',
          subject_id: deng,
          kind: 'fact',
          content: '示例甲周末学绘画。',
          holder_id: deng,
        },
      ],
      '试写',
      '编纂官',
    );
    expect(r.ids).toHaveLength(2);
    const row = getWritableDb().prepare('SELECT * FROM statements WHERE id = ?').get(r.ids[0]) as Record<
      string,
      unknown
    >;
    expect(row.span_start).toBe(TEXT.indexOf('她也觉得'));
    expect(TEXT.slice(row.span_start as number, row.span_end as number)).toBe(row.excerpt);
    expect(row.said_at).toBe('2000-01-03');
    expect(row.hedged).toBe(1);
    expect(row.rank).toBe('normal');
    expect(row.created_by).toBe('编纂官');
    expect(
      (
        getWritableDb().prepare('SELECT statement_status FROM fragments WHERE id = ?').get(f) as {
          statement_status: string;
        }
      ).statement_status,
    ).toBe('extracted');
    expect(count(`SELECT COUNT(*) AS n FROM audit_log WHERE table_name = 'statements'`)).toBe(2);
    expect(
      getWritableDb()
        .prepare(`SELECT actor, reason FROM audit_log WHERE table_name = 'fragments' AND row_id = ?`)
        .all(String(f)),
    ).toEqual([{ actor: '编纂官', reason: `add-statements: statement #${r.ids[0]}` }]);
  });

  it('refuses the whole batch when one excerpt is not in the fragment', () => {
    const f = fragment(TEXT);
    const deng = entity('示例甲');
    const good = {
      fragment_id: f,
      excerpt: '她周末是学绘画的',
      subject_id: deng,
      kind: 'fact',
      content: 'x',
      holder_id: deng,
    };
    const bad = { ...good, excerpt: '她周末学的是绘画' };
    expect(() => addStatements([good, bad], null, '编纂官')).toThrow(/statements\[1\].*not a verbatim part/s);
    expect(count('SELECT COUNT(*) AS n FROM statements')).toBe(0);
  });

  it('asks for span_start when the excerpt occurs twice', () => {
    const f = fragment('好。然后又说好。');
    const me = USER_ENTITY_ID;
    const item = {
      fragment_id: f,
      excerpt: '好',
      subject_id: me,
      kind: 'view',
      content: '用户觉得好。',
      holder_id: me,
    };
    expect(() => addStatements([item], null, 'a')).toThrow(/more than once/);
    const r = addStatements([{ ...item, span_start: 6 }], null, 'a');
    const row = getWritableDb().prepare('SELECT span_start FROM statements WHERE id = ?').get(r.ids[0]) as {
      span_start: number;
    };
    expect(row.span_start).toBe(6);
    expect(() => addStatements([{ ...item, span_start: 1 }], null, 'a')).toThrow(/at span_start 1/);
  });

  it('rejects unknown fields, kinds and attributes, and checks attribute value types', () => {
    const f = fragment(TEXT);
    const deng = entity('示例甲');
    const base = {
      fragment_id: f,
      excerpt: '她周末是学绘画的',
      subject_id: deng,
      kind: 'fact',
      content: 'x',
      holder_id: deng,
    };
    expect(() => addStatements([{ ...base, basis: 'reported' }], null, 'a')).toThrow(/unknown field "basis"/);
    expect(() => addStatements([{ ...base, kind: 'status' }], null, 'a')).toThrow(/kind must be one of/);
    expect(() => addStatements([{ ...base, attribute: 'skill', value: 'x' }], null, 'a')).toThrow(/not in the list/);
    expect(() => addStatements([{ ...base, attribute: 'studied_at' }], null, 'a')).toThrow(/needs object_id/);
    expect(() => addStatements([{ ...base, attribute: 'birth_date', value: '2000-13' }], null, 'a')).toThrow(
      /invalid month/,
    );
    for (const value of ['--12-24', '--02-29', '--01-01'])
      expect(addStatements([{ ...base, attribute: 'birth_date', value }], null, 'a').ids).toHaveLength(1);
    expect(() => addStatements([{ ...base, attribute: 'birth_date', value: '--02-30' }], null, 'a')).toThrow(
      /invalid day/,
    );
    expect(() => addStatements([{ ...base, attribute: 'birth_date', value: '--13-01' }], null, 'a')).toThrow(
      /invalid month/,
    );
    expect(() => addStatements([{ ...base, attribute: 'birth_date', value: '--12' }], null, 'a')).toThrow(
      /--MM-DD when only the month and day are known/,
    );
    expect(() => addStatements([{ ...base, attribute: 'death_date', value: '--12-24' }], null, 'a')).toThrow(
      /value for death_date must be YYYY, YYYY-MM or YYYY-MM-DD$/m,
    );
    expect(() => addStatements([{ ...base, valid_from: '--12-24' }], null, 'a')).toThrow(/valid_from must be YYYY/);
    expect(() => addStatements([{ ...base, valid_from: '2020', valid_to: '2019' }], null, 'a')).toThrow(
      /after valid_to/,
    );
    expect(() => addStatements([{ ...base, valid_from: '去年' }], null, 'a')).toThrow(
      /keep the original wording in time_text/,
    );
  });

  it('refuses merged entities, non-person holders and non-occurrence occurrence ids', () => {
    const f = fragment(TEXT);
    const deng = entity('示例甲');
    const old = entity('示例梦');
    getWritableDb().prepare('UPDATE entities SET merged_into = ? WHERE id = ?').run(deng, old);
    const place = entity('深圳', 'place');
    const base = {
      fragment_id: f,
      excerpt: '她周末是学绘画的',
      subject_id: deng,
      kind: 'fact',
      content: 'x',
      holder_id: deng,
    };
    expect(() => addStatements([{ ...base, subject_id: old }], null, 'a')).toThrow(new RegExp(`merged into ${deng}`));
    expect(() => addStatements([{ ...base, holder_id: place }], null, 'a')).toThrow(/expected person or group/);
    expect(() => addStatements([{ ...base, occurrence_id: place }], null, 'a')).toThrow(/expected occurrence/);
    const talk = entity('1 月 3 日与示例甲交流', 'occurrence');
    expect(addStatements([{ ...base, occurrence_id: talk }], null, 'a').ids).toHaveLength(1);
  });

  it('a correction deprecates the corrected statement from the day it was said', () => {
    const f1 = fragment('示例宙是女生。', '2026-06-01');
    const f2 = fragment('我之前说错了，示例宙是男生。', '2026-07-01');
    const qu = entity('示例宙');
    const [first] = addStatements(
      [
        {
          fragment_id: f1,
          excerpt: '示例宙是女生',
          subject_id: qu,
          kind: 'fact',
          attribute: 'gender',
          value: '女',
          content: '示例宙是女生。',
          holder_id: USER_ENTITY_ID,
        },
      ],
      null,
      'a',
    ).ids;
    const second = addStatements(
      [
        {
          fragment_id: f2,
          excerpt: '示例宙是男生',
          subject_id: qu,
          kind: 'fact',
          attribute: 'gender',
          value: '男',
          content: '示例宙是男生。',
          holder_id: USER_ENTITY_ID,
          corrects: first,
        },
      ],
      null,
      'a',
    );
    expect(second.contradictions).toBe(0);
    const old = getWritableDb().prepare('SELECT rank FROM statements WHERE id = ?').get(first) as { rank: string };
    expect(old.rank).toBe('deprecated');
    const change = getWritableDb()
      .prepare('SELECT * FROM statement_rank_changes WHERE statement_id = ?')
      .get(first) as Record<string, unknown>;
    expect(change.effective_at).toBe('2026-07-01');
    expect(change.basis_statement_id).toBe(second.ids[0]);

    const june = queryStatements({ subject_id: qu, as_of: '2026-06' });
    expect(june.rows.map((r) => [r.id, r.rank])).toEqual([[first, 'normal']]);
    const july = queryStatements({ subject_id: qu, as_of: '2026-07-15' });
    expect(july.rows.map((r) => r.rank)).toEqual(['deprecated', 'normal']);
  });

  it('refuses to correct or retell a statement said later', () => {
    const late = fragment('他在深圳。', '2026-09-01');
    const early = fragment('他在广州。', '2026-01-01');
    const he = entity('示例乙');
    const [lateId] = addStatements(
      [
        {
          fragment_id: late,
          excerpt: '他在深圳',
          subject_id: he,
          kind: 'fact',
          content: '示例乙在深圳。',
          holder_id: USER_ENTITY_ID,
        },
      ],
      null,
      'a',
    ).ids;
    expect(() =>
      addStatements(
        [
          {
            fragment_id: early,
            excerpt: '他在广州',
            subject_id: he,
            kind: 'fact',
            content: '示例乙在广州。',
            holder_id: USER_ENTITY_ID,
            retells: lateId,
          },
        ],
        null,
        'a',
      ),
    ).toThrow(/said after this fragment/);
  });

  it('records a contradiction for differing single-valued attributes that overlap in time, and none when they do not', () => {
    const f = fragment('他 2018 年住广州，2020 年住深圳，有人说他 2018 年住佛山。');
    const he = entity('示例乙');
    const gz = entity('广州', 'place');
    const sz = entity('深圳', 'place');
    const fs = entity('佛山', 'place');
    const at = (excerpt: string, place: number, year: string, holder = USER_ENTITY_ID) => ({
      fragment_id: f,
      excerpt,
      subject_id: he,
      kind: 'fact',
      attribute: 'lives_in',
      object_id: place,
      valid_from: year,
      content: `示例乙 ${year} 年住在某地。`,
      holder_id: holder,
    });
    const r = addStatements([at('2018 年住广州', gz, '2018'), at('2020 年住深圳', sz, '2020')], null, 'a');
    expect(r.contradictions).toBe(0);
    const r2 = addStatements([at('2018 年住佛山', fs, '2018')], null, 'a');
    expect(r2.contradictions).toBe(1);
    const link = getWritableDb()
      .prepare(`SELECT from_id, to_id, created_by FROM statement_links WHERE kind = 'contradicts'`)
      .get() as Record<string, unknown>;
    expect(link).toEqual({ from_id: r2.ids[0], to_id: r.ids[0], created_by: 'host-statements' });
  });

  it('derives entity names and address terms', () => {
    const f = fragment('三姨叫示例美华。');
    const aunt = entity('三姨');
    addStatements(
      [
        {
          fragment_id: f,
          excerpt: '三姨',
          subject_id: aunt,
          kind: 'fact',
          attribute: 'addressed_as',
          value: '三姨',
          content: '用户称她三姨。',
          holder_id: USER_ENTITY_ID,
        },
        {
          fragment_id: f,
          excerpt: '叫示例美华',
          subject_id: aunt,
          kind: 'fact',
          attribute: 'name',
          value: '示例美华',
          content: '三姨名叫示例美华。',
          holder_id: USER_ENTITY_ID,
        },
      ],
      null,
      'a',
    );
    const names = getWritableDb()
      .prepare('SELECT name, kind, perspective_id FROM entity_names WHERE entity_id = ? ORDER BY kind')
      .all(aunt);
    expect(names).toEqual([
      { name: '三姨', kind: 'address_term', perspective_id: USER_ENTITY_ID },
      { name: '示例美华', kind: 'name', perspective_id: null },
    ]);
  });

  it('takes the batch as named fields through the writer entry point', () => {
    const f = fragment(TEXT);
    const deng = entity('示例甲');
    const res = applyWriteOp({
      op: 'add-statements',
      argv: [],
      fields: {
        statements: [
          {
            fragment_id: f,
            excerpt: '她周末是学绘画的',
            subject_id: deng,
            kind: 'fact',
            content: 'x',
            holder_id: deng,
          },
        ],
        rationale: '字段形式',
      },
      actor: '编纂官',
    });
    expect(res.ok).toBe(true);
    const bad = applyWriteOp({
      op: 'add-statements',
      argv: [],
      fields: {
        statements: [
          { fragment_id: f, excerpt: '没有这句话', subject_id: deng, kind: 'fact', content: 'x', holder_id: deng },
        ],
      },
      actor: '编纂官',
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe('CHRONICLE_INVALID_INPUT');

    const read = applyReadOp({ op: 'query-statements', argv: [JSON.stringify({ fragment_id: f })] });
    expect(read.ok).toBe(true);
  });
});

describe('trial-driven rules', () => {
  it('lets a statement correct an earlier item of the same batch', () => {
    const f = fragment('第一个看的是乐器展，不对，第一个看的是古埃及展。');
    const r = addStatements(
      [
        {
          fragment_id: f,
          excerpt: '第一个看的是乐器展',
          subject_id: USER_ENTITY_ID,
          kind: 'happened',
          content: '用户先看了乐器展。',
          holder_id: USER_ENTITY_ID,
        },
        {
          fragment_id: f,
          excerpt: '第一个看的是古埃及展',
          subject_id: USER_ENTITY_ID,
          kind: 'happened',
          content: '用户先看了古埃及展。',
          holder_id: USER_ENTITY_ID,
          corrects: '#0',
        },
      ],
      null,
      'a',
    );
    const [first, second] = r.ids as [number, number];
    expect(
      (getWritableDb().prepare('SELECT rank FROM statements WHERE id = ?').get(first) as { rank: string }).rank,
    ).toBe('deprecated');
    expect(getWritableDb().prepare('SELECT from_id, to_id, kind FROM statement_links').get()).toEqual({
      from_id: second,
      to_id: first,
      kind: 'corrects',
    });
    const self = {
      fragment_id: f,
      excerpt: '乐器展',
      subject_id: USER_ENTITY_ID,
      kind: 'fact',
      content: 'x',
      holder_id: USER_ENTITY_ID,
      retells: '#0',
    };
    expect(() => addStatements([self], null, 'a')).toThrow(/earlier item of this batch/);
  });

  it('records misheard names and relayed claims whose source is not said', () => {
    const f = fragment('乙闻就是乙文师兄。');
    const yang = entity('林乙文');
    addStatements(
      [
        {
          fragment_id: f,
          excerpt: '乙闻就是乙文师兄',
          subject_id: yang,
          kind: 'fact',
          attribute: 'misheard_as',
          value: '乙闻',
          content: '“乙闻”是林乙文名字的识别错字。',
          holder_id: USER_ENTITY_ID,
        },
      ],
      null,
      'a',
    );
    expect(getWritableDb().prepare('SELECT name, kind FROM entity_names WHERE entity_id = ?').get(yang)).toEqual({
      name: '乙闻',
      kind: 'asr_variant',
    });
    const g = fragment('听讲佢今年结婚。');
    expect(
      addStatements(
        [
          {
            fragment_id: g,
            excerpt: '佢今年结婚',
            subject_id: yang,
            kind: 'fact',
            content: '有人说林乙文今年结婚。',
            holder_id: 'unknown',
          },
        ],
        null,
        'a',
      ).ids,
    ).toHaveLength(1);
    expect(queryStatements({ fragment_id: g }).rows[0]?.holder_id).toBeNull();
    const missing = { fragment_id: g, excerpt: '佢今年结婚', subject_id: yang, kind: 'fact', content: 'x' };
    expect(() => addStatements([missing], null, 'a')).toThrow(/or "unknown"/);
  });
});

describe('verification follow-ups', () => {
  it('restores the rank a retracted correction had changed', () => {
    const f1 = fragment('示例宙是女生。', '2026-06-01');
    const f2 = fragment('示例宙是男生。', '2026-07-01');
    const qu = entity('示例宙');
    const base = { subject_id: qu, kind: 'fact', attribute: 'gender', holder_id: USER_ENTITY_ID };
    const [first] = addStatements(
      [{ ...base, fragment_id: f1, excerpt: '示例宙是女生', value: '女', content: '女' }],
      null,
      'a',
    ).ids;
    const [second] = addStatements(
      [{ ...base, fragment_id: f2, excerpt: '示例宙是男生', value: '男', content: '男', corrects: first }],
      null,
      'a',
    ).ids;
    expect(retractStatement(second as number, '原文不是更正', 'a').message).toMatch(
      /1 statement\(s\) it had re-ranked restored/,
    );
    expect(
      (getWritableDb().prepare('SELECT rank FROM statements WHERE id = ?').get(first) as { rank: string }).rank,
    ).toBe('normal');
    expect(queryStatements({ subject_id: qu, as_of: '2026-07-15' }).rows.map((r) => r.rank)).toEqual(['normal']);
  });

  it('links a conflict inside one batch once, and checks the object type of entity attributes', () => {
    const f = fragment('他住广州。他住佛山。');
    const he = entity('示例乙');
    const gz = entity('广州', 'place');
    const fs = entity('佛山', 'place');
    const at = (excerpt: string, place: number, when?: string) => ({
      fragment_id: f,
      excerpt,
      subject_id: he,
      kind: 'fact',
      attribute: 'lives_in',
      object_id: place,
      content: 'x',
      holder_id: USER_ENTITY_ID,
      ...(when ? { valid_from: when } : {}),
    });
    expect(addStatements([at('他住广州', gz), at('他住佛山', fs)], null, 'a').contradictions).toBe(0);
    expect(addStatements([at('他住广州', gz, '2026'), at('他住佛山', fs, '2026')], null, 'a').contradictions).toBe(1);
    expect(() => addStatements([at('他住广州', USER_ENTITY_ID)], null, 'a')).toThrow(/expected place/);
  });
});

describe('backfill decisions', () => {
  it('lets one correction overturn several earlier statements, and undoes them all when retracted', () => {
    const f = fragment('他生于 1990 年。他属马。', '2026-05-01');
    const g = fragment('之前讲的都不对，他生于 1991 年。', '2026-05-02');
    const he = entity('示例乙');
    const [born, horse] = addStatements(
      [
        {
          fragment_id: f,
          excerpt: '他生于 1990 年',
          subject_id: he,
          kind: 'fact',
          attribute: 'birth_date',
          value: '1990',
          content: '示例乙生于 1990 年。',
          holder_id: USER_ENTITY_ID,
        },
        {
          fragment_id: f,
          excerpt: '他属马',
          subject_id: he,
          kind: 'fact',
          content: '示例乙属马。',
          holder_id: USER_ENTITY_ID,
        },
      ],
      null,
      'a',
    ).ids as [number, number];
    const [fix] = addStatements(
      [
        {
          fragment_id: g,
          excerpt: '他生于 1991 年',
          subject_id: he,
          kind: 'fact',
          attribute: 'birth_date',
          value: '1991',
          content: '示例乙生于 1991 年。',
          holder_id: USER_ENTITY_ID,
          corrects: [born, horse],
        },
      ],
      null,
      'a',
    ).ids as [number];
    const rank = (id: number) =>
      (getWritableDb().prepare('SELECT rank FROM statements WHERE id = ?').get(id) as { rank: string }).rank;
    expect([rank(born), rank(horse)]).toEqual(['deprecated', 'deprecated']);
    expect(() =>
      addStatements(
        [
          {
            fragment_id: g,
            excerpt: '他生于 1991 年',
            subject_id: he,
            kind: 'fact',
            content: 'x',
            holder_id: USER_ENTITY_ID,
            retells: [born, horse],
          },
        ],
        null,
        'a',
      ),
    ).toThrow(/retells names one/);
    retractStatement(fix, '抽错', 'a');
    expect([rank(born), rank(horse)]).toEqual(['normal', 'normal']);
  });

  it('keeps a statement down when another live correction still overturns it', () => {
    const f = fragment('他生于 1990 年。', '2026-05-01');
    const g = fragment('不对，他生于 1991 年。', '2026-05-02');
    const h = fragment('再说一次，不是 1990，是 1991。', '2026-05-03');
    const he = entity('示例乙');
    const birth = (fragment_id: number, value: string, extra: Record<string, unknown> = {}) => ({
      fragment_id,
      excerpt: fragment_id === h ? '是 1991' : `他生于 ${value} 年`,
      subject_id: he,
      kind: 'fact',
      attribute: 'birth_date',
      value,
      content: `示例乙生于 ${value} 年。`,
      holder_id: USER_ENTITY_ID,
      ...extra,
    });
    const [born] = addStatements([birth(f, '1990')], null, 'a').ids as [number];
    const [fix1] = addStatements([birth(g, '1991', { corrects: born })], null, 'a').ids as [number];
    const [fix2] = addStatements([birth(h, '1991', { corrects: born })], null, 'a').ids as [number];
    const rank = () =>
      (getWritableDb().prepare('SELECT rank FROM statements WHERE id = ?').get(born) as { rank: string }).rank;
    retractStatement(fix1, '抽错', 'a');
    expect(rank()).toBe('deprecated');
    retractStatement(fix2, '也抽错', 'a');
    expect(rank()).toBe('normal');
  });

  it('leaves a rank the user set after a correction when the correction is retracted', () => {
    const f = fragment('他生于 1990 年。', '2026-05-01');
    const g = fragment('不对，他生于 1991 年。', '2026-05-02');
    const u = fragment('1990 那条不对。', '2026-05-03');
    const he = entity('示例乙');
    const base = { subject_id: he, kind: 'fact', holder_id: USER_ENTITY_ID };
    const [born] = addStatements(
      [{ ...base, fragment_id: f, excerpt: '他生于 1990 年', attribute: 'birth_date', value: '1990', content: 'a' }],
      null,
      'a',
    ).ids as [number];
    const [fix] = addStatements(
      [
        {
          ...base,
          fragment_id: g,
          excerpt: '他生于 1991 年',
          attribute: 'birth_date',
          value: '1991',
          content: 'b',
          corrects: born,
        },
      ],
      null,
      'a',
    ).ids as [number];
    const [word] = addStatements([{ ...base, fragment_id: u, excerpt: '1990 那条不对', content: 'c' }], null, 'a')
      .ids as [number];
    const rankOf = (r: string) =>
      setStatementRank({ id: born, rank: r, basisStatementId: word, basisClarificationId: null, reason: '用户' }, 'a');
    rankOf('preferred');
    rankOf('deprecated');
    retractStatement(fix, '抽错', 'a');
    const rank = (getWritableDb().prepare('SELECT rank FROM statements WHERE id = ?').get(born) as { rank: string })
      .rank;
    expect(rank).toBe('deprecated');
  });

  it('replays the rank history without the retracted statements', () => {
    const he = entity('示例乙');
    const base = { subject_id: he, kind: 'fact', holder_id: USER_ENTITY_ID };
    let day = 1;
    const say = (extra: Record<string, unknown> = {}) => {
      const f = fragment(`第 ${day} 天的话。`, `2026-05-${String(day++).padStart(2, '0')}`);
      return addStatements(
        [{ ...base, fragment_id: f, excerpt: `第 ${day - 1} 天的话`, content: 'x', ...extra }],
        null,
        'a',
      ).ids[0] as number;
    };
    const rank = (id: number) =>
      (getWritableDb().prepare('SELECT rank FROM statements WHERE id = ?').get(id) as { rank: string }).rank;
    const setRank = (id: number, r: string) =>
      setStatementRank({ id, rank: r, basisStatementId: say(), basisClarificationId: null, reason: '用户' }, 'a');

    const a = say();
    const f1 = say({ corrects: a });
    setRank(a, 'preferred');
    const f2 = say({ corrects: a });
    retractStatement(f2, '抽错', 'a');
    expect(rank(a)).toBe('preferred');
    retractStatement(f1, '抽错', 'a');
    expect(rank(a)).toBe('preferred');

    const b = say();
    setRank(b, 'deprecated');
    setRank(b, 'preferred');
    const f3 = say({ corrects: b });
    say({ corrects: b });
    retractStatement(f3, '抽错', 'a');
    expect(rank(b)).toBe('deprecated');

    const asOf = (id: number, date: string) =>
      (
        getWritableDb()
          .prepare(`SELECT ${rankAsOfSql('s', '?')} AS r FROM statements s WHERE s.id = ?`)
          .get(date, id) as { r: string }
      ).r;
    const c = say();
    const g1 = say({ corrects: c });
    const g2 = say({ corrects: c });
    retractStatement(g1, '抽错', 'a');
    retractStatement(g2, '抽错', 'a');
    expect(rank(c)).toBe('normal');
    expect([asOf(c, '2026-05-28'), asOf(c, '9999-12-31')]).toEqual(['normal', 'normal']);
    expect([asOf(a, '2026-05-28'), asOf(a, '9999-12-31')]).toEqual(['preferred', 'preferred']);

    const d = say();
    const h1 = say({ corrects: d });
    setRank(d, 'deprecated');
    retractStatement(h1, '抽错', 'a');
    expect(rank(d)).toBe('deprecated');
  });

  it('keeps the stored rank on the same date rule when changes arrive out of order', () => {
    const he = entity('示例乙');
    const base = { subject_id: he, kind: 'fact', holder_id: USER_ENTITY_ID, content: 'x' };
    const at = (date: string, extra: Record<string, unknown> = {}) =>
      addStatements(
        [{ ...base, fragment_id: fragment(`${date} 的话。`, date), excerpt: `${date} 的话`, ...extra }],
        null,
        'a',
      ).ids[0] as number;
    const rank = (id: number) =>
      (getWritableDb().prepare('SELECT rank FROM statements WHERE id = ?').get(id) as { rank: string }).rank;
    const asOfEnd = (id: number) =>
      (
        getWritableDb()
          .prepare(`SELECT ${rankAsOfSql('s', "'9999-12-31'")} AS r FROM statements s WHERE s.id = ?`)
          .get(id) as { r: string }
      ).r;

    const born = at('2026-04-01');
    setStatementRank(
      { id: born, rank: 'preferred', basisStatementId: at('2026-05-15'), basisClarificationId: null, reason: '用户' },
      'a',
    );
    at('2026-05-10', { corrects: born });
    const late = at('2026-05-12', { corrects: born });
    expect([rank(born), asOfEnd(born)]).toEqual(['preferred', 'preferred']);
    retractStatement(late, '抽错', 'a');
    expect([rank(born), asOfEnd(born)]).toEqual(['preferred', 'preferred']);

    const other = at('2026-04-02');
    at('2026-05-20', { corrects: other });
    const res = setStatementRank(
      { id: other, rank: 'preferred', basisStatementId: at('2026-05-10'), basisClarificationId: null, reason: '用户' },
      'a',
    );
    expect(res.message).toMatch(/stays deprecated/);
    expect([rank(other), asOfEnd(other)]).toEqual(['deprecated', 'deprecated']);
  });

  it('logs on migrate the corrections that found their target already down', () => {
    const he = entity('示例乙');
    const base = { subject_id: he, kind: 'fact', holder_id: USER_ENTITY_ID, content: 'x' };
    const f = fragment('一。', '2026-05-01');
    const g = fragment('二。', '2026-05-02');
    const h = fragment('三。', '2026-05-03');
    const [a] = addStatements([{ ...base, fragment_id: f, excerpt: '一' }], null, 'a').ids as [number];
    const [c1] = addStatements([{ ...base, fragment_id: g, excerpt: '二', corrects: a }], null, 'a').ids as [number];
    const [c2] = addStatements([{ ...base, fragment_id: h, excerpt: '三', corrects: a }], null, 'a').ids as [number];
    getWritableDb().prepare('DELETE FROM statement_rank_changes WHERE basis_statement_id = ?').run(c2);
    applyMigrations(getWritableDb());
    applyMigrations(getWritableDb());
    const rows = getWritableDb()
      .prepare('SELECT basis_statement_id AS b FROM statement_rank_changes WHERE statement_id = ? ORDER BY id')
      .all(a);
    expect(rows).toEqual([{ b: c1 }, { b: c2 }]);
    retractStatement(c1, '抽错', 'a');
    const rank = (getWritableDb().prepare('SELECT rank FROM statements WHERE id = ?').get(a) as { rank: string }).rank;
    expect(rank).toBe('deprecated');
  });

  it('refuses an in-batch reference listed twice', () => {
    const f = fragment('他生于 1990 年，不对，1991 年。', '2026-05-01');
    const he = entity('示例乙');
    const item = (excerpt: string, value: string, extra: Record<string, unknown> = {}) => ({
      fragment_id: f,
      excerpt,
      subject_id: he,
      kind: 'fact',
      attribute: 'birth_date',
      value,
      content: `示例乙生于 ${value} 年。`,
      holder_id: USER_ENTITY_ID,
      ...extra,
    });
    expect(() =>
      addStatements([item('他生于 1990 年', '1990'), item('1991 年', '1991', { corrects: ['#0', '#0'] })], null, 'a'),
    ).toThrow(/"#0" is listed twice/);
  });

  it('accepts an organization as the source of a claim', () => {
    const f = fragment('公司通知下周一放假。');
    const firm = entity('华为', 'organization');
    const r = addStatements(
      [
        {
          fragment_id: f,
          excerpt: '公司通知下周一放假',
          subject_id: USER_ENTITY_ID,
          kind: 'plan',
          content: '华为通知下周一放假。',
          holder_id: firm,
        },
      ],
      null,
      'a',
    );
    expect(r.ids).toHaveLength(1);
  });

  it('records who uses a term of address apart from whose claim it is', () => {
    const f = fragment('示例乙叫我爸做舅舅。我叫她三姨。');
    const he = entity('示例乙');
    const mum = entity('爸爸');
    const aunt = entity('三姨');
    addStatements(
      [
        {
          fragment_id: f,
          excerpt: '示例乙叫我爸做舅舅',
          subject_id: mum,
          kind: 'fact',
          attribute: 'addressed_as',
          value: '舅舅',
          object_id: he,
          content: '示例乙称用户的爸爸为舅舅。',
          holder_id: USER_ENTITY_ID,
        },
        {
          fragment_id: f,
          excerpt: '我叫她三姨',
          subject_id: aunt,
          kind: 'fact',
          attribute: 'addressed_as',
          value: '三姨',
          content: '用户称她为三姨。',
          holder_id: USER_ENTITY_ID,
        },
      ],
      null,
      'a',
    );
    const names = getWritableDb()
      .prepare(`SELECT entity_id, name, perspective_id FROM entity_names WHERE kind = 'address_term' ORDER BY name`)
      .all();
    expect(names).toEqual([
      { entity_id: aunt, name: '三姨', perspective_id: USER_ENTITY_ID },
      { entity_id: mum, name: '舅舅', perspective_id: he },
    ]);
  });

  it('keeps fixed attributes in conflict without dates, and drops stale Host links on migrate', () => {
    const f = fragment('他生于 1990 年。他生于 1992 年。他住广州。他住佛山。');
    const he = entity('示例乙');
    const gz = entity('广州', 'place');
    const fs = entity('佛山', 'place');
    const born = (excerpt: string, value: string) => ({
      fragment_id: f,
      excerpt,
      subject_id: he,
      kind: 'fact',
      attribute: 'birth_date',
      value,
      content: 'x',
      holder_id: USER_ENTITY_ID,
    });
    expect(
      addStatements([born('他生于 1990 年', '1990'), born('他生于 1992 年', '1992')], null, 'a').contradictions,
    ).toBe(1);
    const [a, b] = addStatements(
      [
        {
          fragment_id: f,
          excerpt: '他住广州',
          subject_id: he,
          kind: 'fact',
          attribute: 'lives_in',
          object_id: gz,
          content: 'x',
          holder_id: USER_ENTITY_ID,
        },
        {
          fragment_id: f,
          excerpt: '他住佛山',
          subject_id: he,
          kind: 'fact',
          attribute: 'lives_in',
          object_id: fs,
          content: 'x',
          holder_id: USER_ENTITY_ID,
        },
      ],
      null,
      'a',
    ).ids as [number, number];
    getWritableDb()
      .prepare(
        `INSERT INTO statement_links (from_id, to_id, kind, created_by, created_at) VALUES (?, ?, 'contradicts', 'host-statements', '2026-09-30T00:00:00Z')`,
      )
      .run(b, a);
    applyMigrations(getWritableDb());
    const kept = getWritableDb()
      .prepare(`SELECT COUNT(*) AS n FROM statement_links WHERE kind = 'contradicts'`)
      .get() as { n: number };
    expect(kept.n).toBe(1);
    const audited = getWritableDb()
      .prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE table_name = 'statement_links' AND action = 'DELETE'`)
      .get() as { n: number };
    expect(audited.n).toBe(1);
  });

  it('reads birth orders by position: wordings of one position agree, different positions contradict', () => {
    const f = fragment('他是老三。他排第三。他在家第三。兄弟中排行三。他排老二。他最小。');
    const he = entity('示例乙');
    const order = (excerpt: string, value: string) => ({
      fragment_id: f,
      excerpt,
      subject_id: he,
      kind: 'fact',
      attribute: 'birth_order',
      value,
      content: 'x',
      holder_id: USER_ENTITY_ID,
    });
    const same = addStatements(
      [
        order('他是老三', '老三'),
        order('他在家第三', '第三'),
        order('他排第三', '排第三'),
        order('兄弟中排行三', '兄弟中排行三'),
      ],
      null,
      'a',
    );
    expect(same.contradictions).toBe(0);
    expect(addStatements([order('他最小', '最小')], null, 'a').contradictions).toBe(0);
    expect(addStatements([order('他排老二', '第二')], null, 'a').contradictions).toBe(4);

    const [laosan, disan] = same.ids as [number, number];
    getWritableDb()
      .prepare(
        `INSERT INTO statement_links (from_id, to_id, kind, created_by, created_at) VALUES (?, ?, 'contradicts', 'host-statements', '2026-09-30T00:00:00Z')`,
      )
      .run(disan, laosan);
    applyMigrations(getWritableDb());
    expect(count(`SELECT COUNT(*) AS n FROM statement_links WHERE from_id = ? AND to_id = ?`, disan, laosan)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM statement_links WHERE kind = 'contradicts'`)).toBe(4);
  });

  it('compares values through the attribute’s own reading', () => {
    const text = (value: string) => ({ object_id: null, value });
    for (const [a, b] of [
      ['老三', '第三'],
      ['第三', '兄弟中排行三'],
      ['老大', '第一'],
      ['排第四', '老四'],
      ['第十一', '老11'],
      ['最小', '第一'],
      ['哥哥', '弟弟'],
    ] as const)
      expect(statementValuesDiffer('birth_order', text(a), text(b))).toBe(false);
    for (const [a, b] of [
      ['第二', '第三'],
      ['老大', '老二'],
      ['排第一', '排行十'],
    ] as const)
      expect(statementValuesDiffer('birth_order', text(a), text(b))).toBe(true);
    expect(statementValuesDiffer('gender', text('男'), text('男性'))).toBe(true);
    expect(statementValueKey('birth_order', text('老三'))).toBe(statementValueKey('birth_order', text('排行第三')));
    expect(statementValueKey('birth_order', text('最小'))).toBe('最小');
  });

  it('compares dates at the precision both give', () => {
    const text = (value: string) => ({ object_id: null, value });
    for (const [a, b] of [
      ['1990', '1990-12-24'],
      ['1990-12', '1990-12-24'],
      ['--12-24', '1990-12-24'],
      ['--12-24', '1990-12'],
      ['--12-24', '1990'],
      ['--12-24', '--12-24'],
    ] as const) {
      expect(statementValuesDiffer('birth_date', text(a), text(b))).toBe(false);
      expect(statementValuesDiffer('birth_date', text(b), text(a))).toBe(false);
    }
    for (const [a, b] of [
      ['--12-24', '--12-25'],
      ['--12-24', '1990-11'],
      ['1990-12-24', '1991-12-24'],
      ['1990', '1991-12'],
    ] as const)
      expect(statementValuesDiffer('birth_date', text(a), text(b))).toBe(true);
    expect(statementValuesDiffer('death_date', text('2020'), text('2020-05-01'))).toBe(false);
  });

  it('links birthdays that disagree on a shared part, and drops links between precisions on migrate', () => {
    const f = fragment('她生日是12月24日。她生于1990年12月24日。她是1990年出生的。她生日是12月25日。');
    const she = entity('示例欣语');
    const born = (excerpt: string, value: string) => ({
      fragment_id: f,
      excerpt,
      subject_id: she,
      kind: 'fact',
      attribute: 'birth_date',
      value,
      content: 'x',
      holder_id: USER_ENTITY_ID,
    });
    const agree = addStatements(
      [
        born('她生日是12月24日', '--12-24'),
        born('她生于1990年12月24日', '1990-12-24'),
        born('她是1990年出生的', '1990'),
      ],
      null,
      'a',
    );
    expect(agree.contradictions).toBe(0);
    expect(addStatements([born('她生日是12月25日', '--12-25')], null, 'a').contradictions).toBe(2);

    const [monthDay, , year] = agree.ids as [number, number, number];
    getWritableDb()
      .prepare(
        `INSERT INTO statement_links (from_id, to_id, kind, created_by, created_at) VALUES (?, ?, 'contradicts', 'host-statements', '2026-09-30T00:00:00Z')`,
      )
      .run(year, monthDay);
    applyMigrations(getWritableDb());
    expect(count(`SELECT COUNT(*) AS n FROM statement_links WHERE from_id = ? AND to_id = ?`, year, monthDay)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM statement_links WHERE kind = 'contradicts'`)).toBe(2);
  });
});

describe('rank, retraction and fragment status', () => {
  it('sets a rank only on the user’s own statement or a resolved clarification', () => {
    const f = fragment('他说他生于 1990 年。我确认是 1990 年。', '2026-05-01');
    const he = entity('示例乙');
    const [claim, confirm] = addStatements(
      [
        {
          fragment_id: f,
          excerpt: '他说他生于 1990 年',
          subject_id: he,
          kind: 'fact',
          attribute: 'birth_date',
          value: '1990',
          content: '示例乙说自己生于 1990 年。',
          holder_id: he,
        },
        {
          fragment_id: f,
          excerpt: '我确认是 1990 年',
          subject_id: he,
          kind: 'fact',
          attribute: 'birth_date',
          value: '1990',
          content: '用户确认示例乙生于 1990 年。',
          holder_id: USER_ENTITY_ID,
        },
      ],
      null,
      'a',
    ).ids as [number, number];
    expect(() =>
      setStatementRank(
        { id: confirm, rank: 'preferred', basisStatementId: claim, basisClarificationId: null, reason: 'x' },
        'a',
      ),
    ).toThrow(/user’s own/);
    setStatementRank(
      { id: claim, rank: 'preferred', basisStatementId: confirm, basisClarificationId: null, reason: '用户确认' },
      'a',
    );
    const row = getWritableDb().prepare('SELECT rank FROM statements WHERE id = ?').get(claim) as { rank: string };
    expect(row.rank).toBe('preferred');
    expect(() =>
      setStatementRank(
        { id: claim, rank: 'normal', basisStatementId: null, basisClarificationId: null, reason: 'x' },
        'a',
      ),
    ).toThrow(/exactly one/);
  });

  it('retracts without deleting, and hides retracted rows unless asked', () => {
    const f = fragment(TEXT);
    const deng = entity('示例甲');
    const [id] = addStatements(
      [{ fragment_id: f, excerpt: '她周末是学绘画的', subject_id: deng, kind: 'fact', content: 'x', holder_id: deng }],
      null,
      'a',
    ).ids;
    retractStatement(id as number, '抽错了主语', '审计官');
    expect(queryStatements({ subject_id: deng }).rows).toHaveLength(0);
    expect(queryStatements({ subject_id: deng, include_retracted: true }).rows).toHaveLength(1);
    expect(() => retractStatement(id as number, 'again', 'a')).toThrow(/already retracted/);
  });

  it('restores a retracted correction through restore-statement: the corrected statement goes down again', () => {
    const f = fragment('他生于 1990 年。', '2026-05-01');
    const g = fragment('不对，他生于 1991 年。', '2026-05-02');
    const he = entity('示例乙');
    const birth = (fragment_id: number, value: string, extra: Record<string, unknown> = {}) => ({
      fragment_id,
      excerpt: `他生于 ${value} 年`,
      subject_id: he,
      kind: 'fact',
      attribute: 'birth_date',
      value,
      content: `示例乙生于 ${value} 年。`,
      holder_id: USER_ENTITY_ID,
      ...extra,
    });
    const [b] = addStatements([birth(f, '1990')], null, 'a').ids as [number];
    const [a] = addStatements([birth(g, '1991', { corrects: b })], null, 'a').ids as [number];
    const state = (id: number) =>
      getWritableDb().prepare('SELECT rank, retracted_at FROM statements WHERE id = ?').get(id) as {
        rank: string;
        retracted_at: string | null;
      };
    expect(state(b).rank).toBe('deprecated');
    retractStatement(a, '去重时撤错', '维护');
    expect(state(b).rank).toBe('normal');

    const res = applyWriteOp({ op: 'restore-statement', argv: [String(a), '撤错了，恢复'], actor: '维护' });
    expect(res.ok).toBe(true);
    expect(state(a).retracted_at).toBeNull();
    expect(state(b).rank).toBe('deprecated');
    const audit = getWritableDb()
      .prepare(
        `SELECT actor, reason FROM audit_log WHERE table_name = 'statements' AND row_id = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(String(a));
    expect(audit).toEqual({ actor: '维护', reason: 'restore-statement: 撤错了，恢复' });
  });

  it('refuses to restore a live or missing statement, or without a reason, and changes nothing', () => {
    const f = fragment(TEXT);
    const deng = entity('示例甲');
    const [id] = addStatements(
      [{ fragment_id: f, excerpt: '她周末是学绘画的', subject_id: deng, kind: 'fact', content: 'x', holder_id: deng }],
      null,
      'a',
    ).ids as [number];
    const snapshot = () => ({
      statements: getWritableDb().prepare('SELECT * FROM statements ORDER BY id').all(),
      audit: count('SELECT COUNT(*) AS n FROM audit_log'),
    });
    const before = snapshot();
    for (const argv of [
      [String(id), '恢复'],
      ['999999', '恢复'],
      [String(id), ' '],
    ]) {
      const res = applyWriteOp({ op: 'restore-statement', argv, actor: '维护' });
      expect(res.ok, argv.join(' ')).toBe(false);
      if (!res.ok) expect(res.code).toBe('CHRONICLE_INVALID_INPUT');
    }
    expect(snapshot()).toEqual(before);
    retractStatement(id, '抽错', 'a');
    const missingReason = applyWriteOp({ op: 'restore-statement', argv: [String(id)], actor: '维护' });
    expect(missingReason.ok).toBe(false);
  });

  it('marks a fragment with nothing to record only while it has no statements', () => {
    const empty = fragment('是的');
    markFragmentNothingToRecord(empty, '只是应答', '编纂官');
    const row = getWritableDb()
      .prepare('SELECT statement_status, statement_note FROM fragments WHERE id = ?')
      .get(empty);
    expect(row).toEqual({ statement_status: 'nothing_to_record', statement_note: '只是应答' });

    const f = fragment(TEXT);
    const deng = entity('示例甲');
    addStatements(
      [{ fragment_id: f, excerpt: '她周末是学绘画的', subject_id: deng, kind: 'fact', content: 'x', holder_id: deng }],
      null,
      'a',
    );
    expect(() => markFragmentNothingToRecord(f, 'x', 'a')).toThrow(/already has 1 statement/);
  });
});

describe('names given by statements', () => {
  function sharedOldPerspective() {
    const f = fragment('示例丙叫他三叔。示例丙又叫他三叔。');
    const person = entity('示例叔');
    const speaker = entity('示例丙');
    const say = (excerpt: string, span: number) =>
      addStatements(
        [
          {
            fragment_id: f,
            excerpt,
            span_start: span,
            subject_id: person,
            kind: 'fact',
            attribute: 'addressed_as',
            value: '三叔',
            content: '示例叔被称作三叔。',
            holder_id: speaker,
          },
        ],
        null,
        'test',
      ).ids[0]!;
    const first = say('示例丙叫他三叔', 0);
    const second = say('示例丙又叫他三叔', 8);
    const db = getWritableDb();
    db.prepare('DELETE FROM entity_names WHERE entity_id = ?').run(person);
    db.prepare(
      `INSERT INTO entity_names (id, entity_id, name, kind, perspective_id, statement_id, created_at)
       VALUES (9001, ?, '三叔', 'address_term', ?, ?, '1999-05-05T00:00:00Z')`,
    ).run(person, speaker, first);
    return { person, speaker, first, second };
  }
  const rows = (person: number) =>
    getWritableDb()
      .prepare('SELECT id, name, kind, perspective_id, statement_id, created_at FROM entity_names WHERE entity_id = ?')
      .all(person);

  it('a retraction moves a name with its own perspective to another statement that still gives it', () => {
    const { person, speaker, first, second } = sharedOldPerspective();
    retractStatement(first, 'wrong', 'test');
    expect(rows(person)).toEqual([
      {
        id: 9001,
        name: '三叔',
        kind: 'address_term',
        perspective_id: speaker,
        statement_id: second,
        created_at: '1999-05-05T00:00:00Z',
      },
    ]);
    restoreRetractedStatement(first, 'mistake', 'test');
    expect(rows(person)).toHaveLength(1);
    retractStatement(second, 'wrong', 'test');
    expect(rows(person)).toEqual([expect.objectContaining({ id: 9001, perspective_id: speaker, statement_id: first })]);
  });

  it('a name deleted with the last statement giving it comes back exactly as it was', () => {
    const { person, speaker, first, second } = sharedOldPerspective();
    retractStatement(second, 'wrong', 'test');
    const before = rows(person);
    retractStatement(first, 'wrong', 'test');
    expect(rows(person)).toEqual([]);
    restoreRetractedStatement(first, 'mistake', 'test');
    expect(rows(person)).toEqual(before);
    expect(before).toEqual([
      expect.objectContaining({ id: 9001, perspective_id: speaker, created_at: '1999-05-05T00:00:00Z' }),
    ]);
    retractStatement(first, 'again', 'test');
    restoreRetractedStatement(first, 'again', 'test');
    expect(rows(person)).toEqual(before);
  });
});

describe('identity links', () => {
  it('records "same" only after the entities were merged', () => {
    const a = entity('示例欣');
    const b = entity('示例鑫');
    const { id } = addIdentityLink(b, a, '语音识别可能写错', '编纂官');
    const row = getWritableDb()
      .prepare('SELECT entity_a, entity_b, status FROM entity_identity_links WHERE id = ?')
      .get(id);
    expect(row).toEqual({ entity_a: a, entity_b: b, status: 'pending' });
    expect(addIdentityLink(a, b, 'again', 'a').message).toMatch(/already exists/);
    expect(() => resolveIdentityLink(id, 'same', null, 'a')).toThrow(/merge-entity first/);
    getWritableDb().prepare('UPDATE entities SET merged_into = ? WHERE id = ?').run(a, b);
    resolveIdentityLink(id, 'same', '用户确认', 'a');
    expect(() => resolveIdentityLink(id, 'different', null, 'a')).toThrow(/already same/);
  });
});

describe('schema', () => {
  it('seeds the attribute list from code and survives a second migration', () => {
    applyMigrations(getWritableDb());
    const keys = (
      getWritableDb().prepare('SELECT key FROM attributes ORDER BY rowid').all() as Array<{ key: string }>
    ).map((r) => r.key);
    expect(keys).toEqual(STATEMENT_ATTRIBUTES.map((a) => a.key));
  });
});

describe('ended, time unknown', () => {
  const BREAKUP = '新郎同前一个女朋友分手之后，就搵咗而家嘅新娘';
  const partner = (f: number, subject: number, object: number, extra: Record<string, unknown> = {}) => ({
    fragment_id: f,
    excerpt: '新郎同前一个女朋友分手之后',
    subject_id: subject,
    kind: 'fact',
    attribute: 'partner_of',
    object_id: object,
    content: '她是林丙的前女友，两人已经分手。',
    holder_id: 'unknown',
    ...extra,
  });

  it('stores ended as 0/1, accepts an end on or before the day said and refuses one after it', () => {
    const f = fragment(BREAKUP, '2026-10-03');
    const ex = entity('林丙的前女友');
    const groom = entity('林丙');
    const ids = addStatements(
      [
        partner(f, ex, groom, { ended: true, time_text: '已分手，时间未说' }),
        partner(f, ex, groom, { ended: 'true', valid_to: '2026-10' }),
        partner(f, ex, groom, { ended: false }),
      ],
      null,
      'a',
    ).ids;
    const stored = getWritableDb()
      .prepare(`SELECT ended, valid_to, time_text FROM statements WHERE id IN (${ids.join(',')}) ORDER BY id`)
      .all();
    expect(stored).toEqual([
      { ended: 1, valid_to: null, time_text: '已分手，时间未说' },
      { ended: 1, valid_to: '2026-10', time_text: null },
      { ended: 0, valid_to: null, time_text: null },
    ]);
    expect(queryStatements({ subject_id: ex }).columns).toContain('ended');
    expect(() => addStatements([partner(f, ex, groom, { ended: 'maybe' })], null, 'a')).toThrow(
      /ended must be true or false/,
    );
    expect(() => addStatements([partner(f, ex, groom, { ended: true, valid_to: '2026-11' })], null, 'a')).toThrow(
      /ended is true but valid_to 2026-11 is after the day this was said \(2026-10-03\)/,
    );
  });

  it('reads the end from valid_to, else from the day an ended statement was said', () => {
    const said = '2026-10-03';
    expect(endedBy({ valid_to: '2025', ended: 0, said_at: said }, '2025-12-31')).toBe(false);
    expect(endedBy({ valid_to: '2025', ended: 0, said_at: said }, '2026-01-01')).toBe(true);
    expect(endedBy({ valid_to: null, ended: 1, said_at: said }, '2026-10-02')).toBe(false);
    expect(endedBy({ valid_to: null, ended: 1, said_at: said }, said)).toBe(true);
    expect(endedBy({ valid_to: null, ended: 0, said_at: said }, '9999-12-31')).toBe(false);
    expect(endedBy({ valid_to: null, ended: 1, said_at: null }, '9999-12-31')).toBe(false);
  });

  it('ends an ended statement on the day said even when its coarse valid_to reaches later', () => {
    const said = '2026-05-10';
    const coarse = { valid_to: '2026', ended: 1, said_at: said };
    expect(endedBy(coarse, '2026-05-09')).toBe(false);
    expect(endedBy(coarse, said)).toBe(true);
    expect(endedBy(coarse, '2026-10-04')).toBe(true);
    expect(endedBy({ valid_to: '2025', ended: 1, said_at: said }, '2026-01-01')).toBe(true);
    expect(endedBy({ valid_to: '2026', ended: 0, said_at: said }, '2026-10-04')).toBe(false);
  });

  it('never links a contradiction because a statement says it had ended', () => {
    const f = fragment('佢同阿甲结过婚，早就离咗。而家佢老婆系阿乙，2020 年结婚。', '2026-10-03');
    const he = entity('阿丙');
    const a = entity('阿甲');
    const b = entity('阿乙');
    const spouse = (excerpt: string, object: number, extra: Record<string, unknown>) => ({
      fragment_id: f,
      excerpt,
      subject_id: he,
      kind: 'fact',
      attribute: 'spouse_of',
      object_id: object,
      content: 'x',
      holder_id: USER_ENTITY_ID,
      ...extra,
    });
    const r = addStatements(
      [
        spouse('佢同阿甲结过婚，早就离咗', a, { ended: true, time_text: '早就离咗' }),
        spouse('而家佢老婆系阿乙，2020 年结婚', b, { valid_from: '2020' }),
      ],
      null,
      'a',
    );
    expect(r.contradictions).toBe(0);
    applyMigrations(getWritableDb());
    expect(count(`SELECT COUNT(*) AS n FROM statement_links WHERE kind = 'contradicts'`)).toBe(0);
  });

  describe('an old marriage whose end is known only to the year or month', () => {
    let couples = 0;
    const marriages = (said: string, old: Record<string, unknown>, next: Record<string, unknown>) => {
      const f = fragment('示例丁以前同示例甲结过婚，后来离咗。之后佢同示例乙结婚。', said);
      const n = ++couples;
      const he = entity(`示例丁${n}`);
      const spouse = (excerpt: string, object: number, extra: Record<string, unknown>) => ({
        fragment_id: f,
        excerpt,
        subject_id: he,
        kind: 'fact',
        attribute: 'spouse_of',
        object_id: object,
        content: 'x',
        holder_id: USER_ENTITY_ID,
        ...extra,
      });
      return addStatements(
        [
          spouse('示例丁以前同示例甲结过婚，后来离咗', entity(`示例甲${n}`), old),
          spouse('之后佢同示例乙结婚', entity(`示例乙${n}`), next),
        ],
        null,
        'a',
      );
    };

    it('does not link a new spouse who started in or after that year or month', () => {
      expect(
        marriages('2026-12-20', { valid_from: '2018', valid_to: '2026' }, { valid_from: '2026-07' }).contradictions,
      ).toBe(0);
      expect(
        marriages('2026-12-20', { valid_from: '2018', valid_to: '2026' }, { valid_from: '2026' }).contradictions,
      ).toBe(0);
      expect(marriages('2026-12-20', { valid_to: '2026-05' }, { valid_from: '2026-05-20' }).contradictions).toBe(0);
      expect(marriages('2026-05-10', { valid_to: '2026', ended: true }, { valid_from: '2026-07' }).contradictions).toBe(
        0,
      );
      expect(
        marriages('2026-05-10', { valid_from: '2026', ended: true }, { valid_from: '2026-07' }).contradictions,
      ).toBe(0);
    });

    it('still links two marriages that certainly overlap', () => {
      expect(
        marriages('2028-01-05', { valid_from: '2018', valid_to: '2027' }, { valid_from: '2026-07' }).contradictions,
      ).toBe(1);
      expect(marriages('2026-12-20', { valid_to: '2026-07' }, { valid_from: '2026-03' }).contradictions).toBe(1);
      expect(marriages('2026-12-20', { valid_from: '2026' }, { valid_from: '2026-07' }).contradictions).toBe(1);
      expect(marriages('2026-12-20', { valid_to: '2026-05-10' }, { valid_from: '2026-05-10' }).contradictions).toBe(1);
    });

    it('removes on migrate a link the old rule wrote between them, and keeps a real one', () => {
      const gone = marriages('2026-12-20', { valid_from: '2018', valid_to: '2026' }, { valid_from: '2026-07' }).ids;
      const kept = marriages('2028-01-05', { valid_from: '2018', valid_to: '2027' }, { valid_from: '2026-07' }).ids;
      const db = getWritableDb();
      db.prepare(
        `INSERT OR IGNORE INTO statement_links (from_id, to_id, kind, created_by, created_at) VALUES (?, ?, 'contradicts', 'host-statements', '2026-09-30T00:00:00Z')`,
      ).run(gone[1], gone[0]);
      applyMigrations(db);
      expect(
        count(`SELECT COUNT(*) AS n FROM statement_links WHERE kind = 'contradicts' AND from_id = ?`, gone[1]),
      ).toBe(0);
      expect(
        count(`SELECT COUNT(*) AS n FROM statement_links WHERE kind = 'contradicts' AND from_id = ?`, kept[1]),
      ).toBe(1);
    });
  });

  it('adds the column on migrate to a database that predates it, once', () => {
    const db = getWritableDb();
    const f = fragment(BREAKUP, '2026-10-03');
    const ex = entity('林丙的前女友');
    const groom = entity('林丙');
    const [id] = addStatements([partner(f, ex, groom)], null, 'a').ids;
    db.exec('DROP VIEW graph_edges; ALTER TABLE statements DROP COLUMN ended;');
    expect(applyMigrations(db).applied).toContain('statements.ended');
    expect(db.prepare('SELECT ended FROM statements WHERE id = ?').get(id)).toEqual({ ended: 0 });
    expect(applyMigrations(db).applied).not.toContain('statements.ended');
    expect(() => db.prepare('UPDATE statements SET ended = 2 WHERE id = ?').run(id)).toThrow(/CHECK/);
    expect(applyReadOp({ op: 'graph-expand', argv: [JSON.stringify({ seed: `entity:${ex}` })] }).ok).toBe(true);
  });
});
