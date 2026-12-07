import Database from 'better-sqlite3';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { getWritableDb } from './connection.js';
import { attributeLabel } from './attribute-labels.js';
import { applyReadOp } from './dispatch.js';
import { addOccurrence, setOccurrenceParent } from './occurrences.js';
import { addStatements, STATEMENT_ATTRIBUTES, USER_ENTITY_ID } from './statements.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';
import {
  genderFromTerm,
  kinshipTo,
  profileOccurrenceSql,
  collectiveHappenedSql,
  STATEMENT_SELECT,
  viewDay,
  viewKinship,
  viewOccurrence,
  viewProfile,
  viewProfileSection,
  viewTimeline,
} from './views.js';

let testDir: string;

beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('views-'));
});

afterEach(() => {
  teardownChronicleTestDb(testDir);
});

function fragment(text: string, date: string): number {
  const info = getWritableDb()
    .prepare(`INSERT INTO fragments (raw_text, conversation_date, created_at) VALUES (?, ?, ?)`)
    .run(text, date, `${date}T10:00:00Z`);
  return Number(info.lastInsertRowid);
}

function entity(name: string, type = 'person'): number {
  const info = getWritableDb()
    .prepare(
      `INSERT INTO entities (type, canonical_name, display_name, first_mentioned, last_updated)
       VALUES (?, ?, ?, '2026-01-01', '2026-01-01')`,
    )
    .run(type, name, name);
  return Number(info.lastInsertRowid);
}

const me = USER_ENTITY_ID;

it('projects timeline participants and telling counts from dated statements, and keeps source dates distinct', () => {
  const guest = entity('来客');
  const place = entity('会场', 'place');
  const occurrence = addOccurrence({ title: '聚会', date: '2026-01-02', statementIds: [], reason: '分组' }, 'test').id;
  const first = fragment('我参加聚会，在会场。', '2026-01-03');
  say(first, [
    { excerpt: '我参加聚会', subject_id: me, kind: 'happened', occurrence_id: occurrence, valid_from: '2026-01-02' },
    { excerpt: '在会场', subject_id: occurrence, attribute: 'located_in', object_id: place, kind: 'fact' },
  ]);
  const later = fragment('来客也参加聚会。', '2026-02-01');
  say(later, [
    {
      excerpt: '来客也参加聚会',
      subject_id: guest,
      kind: 'happened',
      occurrence_id: occurrence,
      valid_from: '2026-01-02',
    },
  ]);
  const old = viewTimeline({ as_of: '2026-01-31' }).occurrences as Array<Record<string, unknown>>;
  expect(old).toHaveLength(1);
  expect(old[0]).toMatchObject({ tellings: 1, place: { id: place, name: '会场' } });
  expect(old[0].people).not.toContainEqual({ id: guest, name: '来客' });
  expect(viewTimeline({ as_of: '2026-01-31', entity_id: guest }).occurrences).toEqual([]);
  expect((viewTimeline({}).occurrences as Array<Record<string, unknown>>)[0]).toMatchObject({ tellings: 2 });
  expect(viewProfile({ entity_id: guest, as_of: '2026-01-31' }).entity).toMatchObject({
    first_said_at: null,
    last_said_at: null,
  });
  expect(viewProfile({ entity_id: guest }).entity).toMatchObject({
    first_said_at: '2026-02-01',
    last_said_at: '2026-02-01',
  });
  expect((viewDay({ date: '2026-01-03' }).fragments as Array<Record<string, unknown>>)[0]).toMatchObject({
    said_at: '2026-01-03',
    created_at: '2026-01-03T10:00:00Z',
  });
});

it('keeps periods with open starts or ends when they overlap the requested range', () => {
  const f = fragment('我住在这里', '2026-01-01');
  say(f, [
    {
      excerpt: '我住在这里',
      subject_id: me,
      kind: 'fact',
      attribute: 'lives_in',
      object_id: entity('这里', 'place'),
      valid_to: '2027-03',
    },
    {
      excerpt: '我住在这里',
      subject_id: me,
      kind: 'fact',
      attribute: 'works_at',
      object_id: entity('单位', 'organization'),
      valid_from: '2024-11',
    },
  ]);
  expect(viewTimeline({ from: '2026-04-16', to: '2026-04-20' }).periods as unknown[]).toHaveLength(2);
  expect(viewTimeline({ from: '2023', to: '2023' }).periods as unknown[]).toHaveLength(1);
  expect(viewTimeline({ from: '2028', to: '2028' }).periods as unknown[]).toHaveLength(1);
});

function say(f: number, items: Array<Record<string, unknown>>): number[] {
  return addStatements(
    items.map((i) => ({ fragment_id: f, holder_id: me, content: '…', ...i })),
    null,
    'test',
  ).ids;
}

describe('profile attribute labels', () => {
  it('returns attribute labels in the requested language, Chinese by default', () => {
    const f = fragment('他在工作，他的父亲也在，他的职业是医生', '2026-01-03');
    const dad = entity('父亲');
    const firm = entity('单位', 'organization');
    say(f, [
      { excerpt: '他在工作', subject_id: dad, kind: 'fact', attribute: 'works_at', object_id: firm },
      { excerpt: '他的父亲', subject_id: dad, kind: 'fact', attribute: 'parent_of', object_id: me },
      { excerpt: '他的职业是医生', subject_id: dad, kind: 'fact', attribute: 'occupation', value: '医生' },
    ]);
    const labels = (view: ReturnType<typeof viewProfile>): Record<string, string> =>
      Object.fromEntries((view.attributes as Array<{ key: string; label: string }>).map((a) => [a.key, a.label]));
    expect(labels(viewProfile({ entity_id: dad }))).toEqual({
      works_at: '工作',
      parent_of: '子女',
      occupation: '职业',
    });
    expect(labels(viewProfile({ entity_id: dad, lang: 'zh-CN' }))).toMatchObject({ occupation: '职业' });
    expect(labels(viewProfile({ entity_id: dad, lang: 'en' }))).toEqual({
      works_at: 'Works at',
      parent_of: 'Children',
      occupation: 'Occupation',
    });
    expect(labels(viewProfile({ entity_id: dad, lang: 'zh-HK' }))).toEqual({
      works_at: '工作',
      parent_of: '子女',
      occupation: '職業',
    });
    expect(labels(viewProfile({ entity_id: dad, lang: 'ja' }))).toMatchObject({
      occupation: '職業',
      works_at: '勤務先',
    });
    expect(labels(viewProfile({ entity_id: dad, lang: 'fr' }))).toMatchObject({ occupation: '职业' });
    const incoming = (lang: string) =>
      viewProfile({ entity_id: firm, lang }).incoming as Array<{ key: string; label: string }>;
    expect(incoming('en').find((a) => a.key === 'works_at')?.label).toBe('People who work here');
    expect(incoming('zh-CN').find((a) => a.key === 'works_at')?.label).toBe('在这里工作的人');
  });

  it('has a label in every language for every attribute the profile can show', () => {
    const missing = '<missing>';
    for (const spec of STATEMENT_ATTRIBUTES) {
      for (const lang of ['en', 'zh-HK', 'ja'] as const) {
        expect(attributeLabel(spec.key, 'own', lang, missing), `${spec.key} ${lang}`).not.toBe(missing);
        if (spec.objectSide)
          expect(attributeLabel(spec.key, 'incoming', lang, missing), `${spec.key} incoming ${lang}`).not.toBe(missing);
      }
    }
  });
});

describe('genderFromTerm', () => {
  it('reads gender from family terms and refuses mixed ones', () => {
    expect(genderFromTerm('三姨')).toBe('female');
    expect(genderFromTerm('大伯')).toBe('male');
    expect(genderFromTerm('阿杰')).toBeNull();
    expect(genderFromTerm('叔婆')).toBe('female');
    expect(genderFromTerm('姨父')).toBe('male');
    expect(genderFromTerm('姐夫')).toBe('male');
    expect(genderFromTerm('姑丈')).toBe('male');
    expect(genderFromTerm('伯母')).toBe('female');
    expect(genderFromTerm('表哥')).toBe('male');
    expect(genderFromTerm('女婿')).toBe('male');
    expect(genderFromTerm('孙女婿')).toBe('male');
    expect(genderFromTerm('弟媳')).toBe('female');
    expect(genderFromTerm('妹仔')).toBe('female');
  });
});

describe('viewProfile', () => {
  it('uses an injected readonly DB through merges, names, profile and every kinship helper', async () => {
    const dad = entity('父亲');
    const aunt = entity('二姑');
    const merged = entity('旧二姑');
    const f = fragment('父亲是男的。二姑是女的。二姑是父亲的姐妹。二姑排行二。', '2026-05-01');
    say(f, [
      { excerpt: '父亲是男的', subject_id: dad, kind: 'fact', attribute: 'gender', value: '男' },
      { excerpt: '父亲是男的', subject_id: dad, kind: 'fact', attribute: 'parent_of', object_id: me },
      { excerpt: '二姑是女的', subject_id: aunt, kind: 'fact', attribute: 'gender', value: '女' },
      { excerpt: '二姑是父亲的姐妹', subject_id: aunt, kind: 'fact', attribute: 'sibling_of', object_id: dad },
      { excerpt: '二姑排行二', subject_id: aunt, kind: 'fact', attribute: 'birth_order', value: '二' },
    ]);
    const writable = getWritableDb();
    writable.prepare('UPDATE entities SET merged_into = ? WHERE id = ?').run(aunt, merged);
    const snapshot = path.join(testDir, 'readonly-snapshot.db');
    await writable.backup(snapshot);
    writable.prepare("UPDATE entities SET display_name = '错误全局名字' WHERE id = ?").run(aunt);
    writable.prepare("UPDATE statements SET value = '女' WHERE subject_id = ? AND attribute = 'gender'").run(dad);
    const readonly = new Database(snapshot, { readonly: true, fileMustExist: true });
    try {
      expect(readonly.readonly).toBe(true);
      const profile = viewProfile({ entity_id: merged }, readonly);
      expect(profile.entity).toMatchObject({ id: aunt, display_name: '二姑' });
      const kinship = viewKinship({ entity_id: merged }, readonly);
      expect(kinship.derived).toMatchObject({ term: '姑妈', birth_orders: { [aunt]: '二' } });
      expect(profile.kinship).toEqual(kinship.derived);
      expect(kinshipTo(aunt, '9999-12-31', readonly)).toEqual(kinship.derived);
      expect((viewKinship({ entity_id: aunt }).derived as { term: string }).term).toBe('姨妈');
    } finally {
      readonly.close();
    }
  });

  it('dates participated occurrences and excludes retracted or deprecated participation and address terms', () => {
    const person = entity('小陈');
    const f = fragment('小陈去聚会。我叫他哥哥。', '2026-08-01');
    const [old, term, withdrawn] = say(f, [
      { excerpt: '小陈去聚会', subject_id: person, kind: 'happened', valid_from: '2026-07-31' },
      { excerpt: '我叫他哥哥', subject_id: person, kind: 'fact', attribute: 'addressed_as', value: '哥哥' },
      { excerpt: '小陈', subject_id: person, kind: 'happened' },
    ]);
    const f2 = fragment('是八月二日去聚会。我叫他弟弟。', '2026-08-03');
    const [current] = say(f2, [
      { excerpt: '是八月二日去聚会', subject_id: person, kind: 'happened', valid_from: '2026-08-02', corrects: old },
      {
        excerpt: '我叫他弟弟',
        subject_id: person,
        kind: 'fact',
        attribute: 'addressed_as',
        value: '弟弟',
        corrects: term,
      },
    ]);
    addOccurrence({ title: '旧聚会', date: '2026-07-31', statementIds: [old!], reason: 'r' }, 'test');
    addOccurrence({ title: '已撤回事', date: '2026-08-01', statementIds: [withdrawn!], reason: 'r' }, 'test');
    const occurrence = addOccurrence(
      { title: '聚会', date: '2026-08-02', statementIds: [current!], reason: 'r' },
      'test',
    ).id;
    getWritableDb().prepare("UPDATE statements SET retracted_at = '2026-08-04' WHERE id = ?").run(withdrawn);
    expect(viewProfile({ entity_id: person }).occurrences).toEqual([
      { id: occurrence, title: '聚会', date: '2026-08-02', statements: 1, last_said: '2026-08-03' },
    ]);
    expect(viewKinship({ entity_id: person }).user_terms).toEqual([expect.objectContaining({ value: '弟弟' })]);
  });

  it('takes the current value, keeps history, flags fixed conflicts and infers gender from terms', () => {
    const he = entity('示例乙');
    const gz = entity('广州', 'place');
    const sz = entity('深圳', 'place');
    const f1 = fragment('他2024年住广州。他生于1990年。我叫他表哥。', '2026-03-01');
    const f2 = fragment('他今年搬去深圳。他生于1991年。', '2026-06-01');
    say(f1, [
      {
        excerpt: '他2024年住广州',
        subject_id: he,
        kind: 'fact',
        attribute: 'lives_in',
        object_id: gz,
        valid_from: '2024',
      },
      { excerpt: '他生于1990年', subject_id: he, kind: 'fact', attribute: 'birth_date', value: '1990' },
      { excerpt: '我叫他表哥', subject_id: he, kind: 'fact', attribute: 'addressed_as', value: '表哥' },
    ]);
    say(f2, [
      {
        excerpt: '他今年搬去深圳',
        subject_id: he,
        kind: 'fact',
        attribute: 'lives_in',
        object_id: sz,
        valid_from: '2026',
      },
      { excerpt: '他生于1991年', subject_id: he, kind: 'fact', attribute: 'birth_date', value: '1991' },
    ]);
    const p = viewProfile({ entity_id: he, as_of: '2026-07-01' });
    const attr = (k: string) =>
      (
        p.attributes as Array<{
          key: string;
          current: Array<{ object_id: number | null; value: string | null }>;
          conflict: boolean;
          history: unknown[];
        }>
      ).find((a) => a.key === k);
    expect(attr('lives_in')?.current.map((s) => s.object_id)).toEqual([sz]);
    expect(attr('lives_in')?.history).toHaveLength(1);
    expect(attr('birth_date')?.conflict).toBe(true);
    expect(p.gender).toMatchObject({ value: '男', source: 'address_term' });

    const then = viewProfile({ entity_id: he, as_of: '2026-04-01' });
    const thenAttr = (
      then.attributes as Array<{ key: string; current: Array<{ object_id: number | null }>; conflict: boolean }>
    ).find((a) => a.key === 'lives_in');
    expect(thenAttr?.current.map((s) => s.object_id)).toEqual([gz]);
  });

  it('moves an ended occupation to history and shows it as current when it resumes', () => {
    const person = entity('示例老师');
    const occupation = { subject_id: person, kind: 'fact', attribute: 'occupation', value: '教师' };
    say(fragment('她是教师', '2020-01-01'), [{ ...occupation, excerpt: '她是教师' }]);
    say(fragment('她不再当教师', '2021-01-01'), [{ ...occupation, excerpt: '她不再当教师', ended: true }]);
    expect(viewProfile({ entity_id: person }).attributes).toContainEqual(
      expect.objectContaining({
        key: 'occupation',
        current: [],
        history: [expect.objectContaining({ value: '教师' })],
      }),
    );
    say(fragment('她又当教师了', '2022-01-01'), [{ ...occupation, excerpt: '她又当教师了' }]);
    expect(viewProfile({ entity_id: person }).attributes).toContainEqual(
      expect.objectContaining({
        key: 'occupation',
        current: [expect.objectContaining({ value: '教师' })],
      }),
    );
  });

  it('shows a birthday told at different precision without a conflict', () => {
    const she = entity('示例欣语');
    const f = fragment('她的生日是12月24日。她生于1990年。她生于1991年12月24日。', '2026-10-02');
    say(f, [
      { excerpt: '她的生日是12月24日', subject_id: she, kind: 'fact', attribute: 'birth_date', value: '--12-24' },
      { excerpt: '她生于1990年', subject_id: she, kind: 'fact', attribute: 'birth_date', value: '1990' },
    ]);
    type Attr = { key: string; current: Array<{ value: string | null }>; conflict: boolean };
    const birth = () => (viewProfile({ entity_id: she }).attributes as Attr[]).find((a) => a.key === 'birth_date')!;
    expect(
      birth()
        .current.map((s) => s.value)
        .sort(),
    ).toEqual(['--12-24', '1990']);
    expect(birth().conflict).toBe(false);
    say(f, [
      { excerpt: '她生于1991年12月24日', subject_id: she, kind: 'fact', attribute: 'birth_date', value: '1991-12-24' },
    ]);
    expect(birth().conflict).toBe(true);
  });

  it('shows a spouse told three times as one row with its retellings, not as history', () => {
    const wife = entity('丁某');
    const husband = entity('林丙');
    const other = entity('某前任');
    const f1 = fragment('林丙带妻丁某回来', '2026-03-22');
    const f2 = fragment('林丙带了他夫人：丁某回来', '2026-03-22');
    const f3 = fragment('妻子丁某周末喜欢去书店', '2026-04-06');
    const f4 = fragment('丁某以前同某前任结过婚。又讲一次，佢同某前任结过婚', '2026-05-01');
    const spouse = (f: number, excerpt: string, object_id: number, extra: Record<string, unknown> = {}) =>
      say(f, [{ excerpt, subject_id: wife, kind: 'fact', attribute: 'spouse_of', object_id, ...extra }])[0];
    const told = [
      spouse(f1, '林丙带妻丁某', husband),
      spouse(f2, '林丙带了他夫人：丁某回来', husband),
      spouse(f3, '妻子丁某', husband),
    ];
    spouse(f4, '丁某以前同某前任结过婚', other, { valid_to: '2020' });
    spouse(f4, '佢同某前任结过婚', other, { valid_to: '2020' });
    const p = viewProfile({ entity_id: wife });
    const attr = (
      p.attributes as Array<{
        key: string;
        current: Array<{ id: number; object_id: number; retellings: Array<{ id: number }> }>;
        history: Array<{ object_id: number; retellings: unknown[] }>;
      }>
    ).find((a) => a.key === 'spouse_of')!;
    expect(attr.current.map((s) => s.object_id)).toEqual([husband]);
    expect([attr.current[0].id, ...attr.current[0].retellings.map((r) => r.id)].sort()).toEqual([...told].sort());
    expect(attr.history.map((s) => s.object_id)).toEqual([other]);
    expect(attr.history[0].retellings).toHaveLength(1);
  });

  it('shows two wordings of one birth order as one value without a conflict', () => {
    const he = entity('示例乙');
    const f = fragment('他是老三。兄弟中排行三。他最小。', '2026-03-01');
    const [laosan, paihang] = say(f, [
      { excerpt: '他是老三', subject_id: he, kind: 'fact', attribute: 'birth_order', value: '老三' },
      { excerpt: '兄弟中排行三', subject_id: he, kind: 'fact', attribute: 'birth_order', value: '兄弟中排行三' },
      { excerpt: '他最小', subject_id: he, kind: 'fact', attribute: 'birth_order', value: '最小' },
    ]);
    const attr = () =>
      (
        viewProfile({ entity_id: he }).attributes as Array<{
          key: string;
          current: Array<{ id: number; value: string; retellings: Array<{ id: number }> }>;
          conflict: boolean;
        }>
      ).find((a) => a.key === 'birth_order')!;
    const shown = attr().current;
    expect(shown.map((s) => s.value).sort()).toEqual(['兄弟中排行三', '最小'].sort());
    expect(shown.find((s) => s.id === paihang)?.retellings.map((r) => r.id)).toEqual([laosan]);
    expect(attr().conflict).toBe(false);

    const g = fragment('他排第二。', '2026-04-01');
    say(g, [{ excerpt: '他排第二', subject_id: he, kind: 'fact', attribute: 'birth_order', value: '第二' }]);
    expect(attr().conflict).toBe(true);
  });
});

describe('viewProfile relations on both pages', () => {
  it('gives a gender to people only', () => {
    const person = entity('示例丙');
    const place = entity('示例广场', 'place');
    const f = fragment('示例丙是男的。示例广场是男的。', '2026-10-03');
    say(f, [
      { excerpt: '示例丙是男的', subject_id: person, kind: 'fact', attribute: 'gender', value: '男' },
      { excerpt: '示例广场是男的', subject_id: place, kind: 'fact', attribute: 'gender', value: '男' },
    ]);
    expect(viewProfile({ entity_id: person }).gender).toMatchObject({ value: '男', source: 'statement' });
    expect(viewProfile({ entity_id: place }).gender).toBeNull();
  });

  type Rel = { key: string; label: string; current: Array<{ subject_id: number; object_id: number | null }> };
  it('shows a place where things happened and counts the statements pointing at it', () => {
    const venue = entity('湾仔渔村', 'place');
    const wedding = entity('林丙婚宴', 'occurrence');
    const f = fragment('晚上在湾仔渔村二楼大厅晚宴', '2026-10-02');
    say(f, [{ excerpt: '湾仔渔村', subject_id: wedding, kind: 'fact', attribute: 'located_in', object_id: venue }]);
    const p = viewProfile({ entity_id: venue });
    expect(p.statement_count).toBe(1);
    const rel = (p.incoming as Rel[]).find((a) => a.key === 'located_in')!;
    expect(rel.label).toBe('在这里发生的事');
    expect(rel.current.map((s) => s.subject_id)).toEqual([wedding]);
    expect(p.mentioned_in).toEqual([]);
    expect(viewProfile({ entity_id: venue, as_of: '2026-10-01' }).statement_count).toBe(0);
  });

  it('dates first and last mention from statements on either side', () => {
    type Dated = { first_said_at: string | null; last_said_at: string | null };
    const days = (id: number) => {
      const e = viewProfile({ entity_id: id }).entity as Dated;
      return [e.first_said_at?.slice(0, 10), e.last_said_at?.slice(0, 10)];
    };
    const venue = entity('湾仔渔村', 'place');
    const wedding = entity('林丙婚宴', 'occurrence');
    say(fragment('婚宴喺湾仔渔村', '2026-09-20'), [
      { excerpt: '湾仔渔村', subject_id: wedding, kind: 'fact', attribute: 'located_in', object_id: venue },
    ]);
    say(fragment('又讲起湾仔渔村嘅婚宴', '2026-10-05'), [
      { excerpt: '湾仔渔村', subject_id: wedding, kind: 'fact', attribute: 'located_in', object_id: venue },
    ]);
    expect(days(venue)).toEqual(['2026-09-20', '2026-10-05']);

    const groom = entity('林丙');
    const father = entity('林丙的爸爸');
    say(fragment('林丙做厨师', '2026-10-09'), [
      { excerpt: '林丙做厨师', subject_id: groom, kind: 'fact', attribute: 'occupation', value: '厨师' },
    ]);
    say(fragment('林丙的爸爸系佢老豆', '2026-09-01'), [
      { excerpt: '林丙的爸爸', subject_id: father, kind: 'fact', attribute: 'parent_of', object_id: groom },
    ]);
    expect(days(groom)).toEqual(['2026-09-01', '2026-10-09']);
  });

  it("names a parent's child 子女 and the child's parent 父母 from one statement", () => {
    const father = entity('示例子');
    const son = entity('示例戊');
    const f = fragment('叔叔甲，即系示例戊嘅爸爸', '2026-10-03');
    say(f, [
      { excerpt: '叔叔甲，即系示例戊嘅爸爸', subject_id: father, kind: 'fact', attribute: 'parent_of', object_id: son },
    ]);
    const out = (viewProfile({ entity_id: father }).attributes as Rel[]).find((a) => a.key === 'parent_of')!;
    expect(out.label).toBe('子女');
    expect(out.current.map((s) => s.object_id)).toEqual([son]);
    const back = (viewProfile({ entity_id: son }).incoming as Rel[]).find((a) => a.key === 'parent_of')!;
    expect(back.label).toBe('父母');
    expect(back.current.map((s) => s.subject_id)).toEqual([father]);
    expect((back.current[0] as { mention_count?: number }).mention_count).toBe(1);
  });

  type Split = {
    key: string;
    current: Array<{ subject_id: number; object_id: number | null; retellings?: unknown[] }>;
    history: Array<{ subject_id: number; object_id: number | null; retellings?: unknown[] }>;
  };
  const sides = (ex: number, groom: number, asOf?: string) => ({
    exSide: (viewProfile({ entity_id: ex, as_of: asOf }).attributes as Split[]).find((a) => a.key === 'partner_of')!,
    groomSide: (viewProfile({ entity_id: groom, as_of: asOf }).incoming as Split[]).find(
      (a) => a.key === 'partner_of',
    )!,
  });

  it('shows an ex-girlfriend whose relation ended before today as past on both pages', () => {
    const groom = entity('林丙');
    const ex = entity('林丙的前女友');
    const f = fragment('新郎同前一个女朋友分手之后，就搵咗而家嘅新娘', '2026-10-03');
    say(f, [
      {
        excerpt: '新郎同前一个女朋友分手之后',
        subject_id: ex,
        kind: 'fact',
        attribute: 'partner_of',
        object_id: groom,
        valid_to: '2025',
      },
    ]);
    const { exSide, groomSide } = sides(ex, groom);
    expect((exSide as unknown as Rel).label).toBe('恋人');
    expect(exSide.current).toEqual([]);
    expect(exSide.history.map((s) => s.object_id)).toEqual([groom]);
    expect((groomSide as unknown as Rel).label).toBe('恋人');
    expect(groomSide.current).toEqual([]);
    expect(groomSide.history.map((s) => s.subject_id)).toEqual([ex]);
  });

  it('shows a relation told as ended without a date as past from the day it was said', () => {
    const groom = entity('林丙');
    const ex = entity('林丙的前女友');
    const f = fragment('新郎同前一个女朋友分手之后，就搵咗而家嘅新娘', '2026-10-03');
    const [id] = say(f, [
      {
        excerpt: '新郎同前一个女朋友分手之后',
        subject_id: ex,
        kind: 'fact',
        attribute: 'partner_of',
        object_id: groom,
        ended: true,
        time_text: '已分手，时间未说',
      },
    ]);
    const { exSide, groomSide } = sides(ex, groom);
    expect(exSide.current).toEqual([]);
    expect(exSide.history).toEqual([expect.objectContaining({ id, object_id: groom, ended: 1 })]);
    expect(groomSide.current).toEqual([]);
    expect(groomSide.history).toEqual([expect.objectContaining({ id, subject_id: ex, ended: 1 })]);
    expect(sides(ex, groom, '2026-10-03').exSide.current).toEqual([]);
  });

  it('shows a relation told as ended with a coarse valid_to as past from the day it was said', () => {
    const groom = entity('林丙');
    const ex = entity('林丙的前女友');
    const f = fragment('新郎今年同前一个女朋友分咗手', '2026-05-10');
    const [id] = say(f, [
      {
        excerpt: '新郎今年同前一个女朋友分咗手',
        subject_id: ex,
        kind: 'fact',
        attribute: 'partner_of',
        object_id: groom,
        valid_to: '2026',
        ended: true,
      },
    ]);
    const { exSide, groomSide } = sides(ex, groom, '2026-10-04');
    expect(exSide.current).toEqual([]);
    expect(exSide.history).toEqual([expect.objectContaining({ id, valid_to: '2026', ended: 1 })]);
    expect(groomSide.current).toEqual([]);
    expect(groomSide.history).toEqual([expect.objectContaining({ id, subject_id: ex })]);
  });

  it('lets the latest telling of a relation decide whether it has ended', () => {
    const him = entity('阿明');
    const her = entity('阿芳');
    const other = entity('阿玲');
    const f1 = fragment('阿明同阿芳分咗手。阿明而家同阿玲拍拖。', '2026-03-01');
    const f2 = fragment('阿明同阿芳又喺埋一齐。', '2026-06-01');
    const partner = (excerpt: string, object: number, extra: Record<string, unknown> = {}) => ({
      excerpt,
      subject_id: him,
      kind: 'fact',
      attribute: 'partner_of',
      object_id: object,
      ...extra,
    });
    say(f1, [partner('阿明同阿芳分咗手', her, { ended: true }), partner('阿明而家同阿玲拍拖', other)]);
    const before = (viewProfile({ entity_id: him, as_of: '2026-04-01' }).attributes as Split[]).find(
      (a) => a.key === 'partner_of',
    )!;
    expect(before.current.map((s) => s.object_id)).toEqual([other]);
    expect(before.history.map((s) => s.object_id)).toEqual([her]);
    say(f2, [partner('阿明同阿芳又喺埋一齐', her)]);
    const after = (viewProfile({ entity_id: him }).attributes as Split[]).find((a) => a.key === 'partner_of')!;
    expect(after.current.map((s) => s.object_id).sort()).toEqual([her, other].sort());
    expect(after.history).toEqual([]);
    expect(after.current.find((s) => s.object_id === her)!.retellings).toHaveLength(1);
  });

  it('leaves a single-valued relation with no current value once every telling has ended', () => {
    const he = entity('阿丙');
    const wife = entity('阿甲');
    const f = fragment('阿丙同阿甲早就离咗婚。', '2026-05-01');
    say(f, [
      {
        excerpt: '阿丙同阿甲早就离咗婚',
        subject_id: he,
        kind: 'fact',
        attribute: 'spouse_of',
        object_id: wife,
        ended: true,
        time_text: '早就',
      },
    ]);
    const spouse = (viewProfile({ entity_id: he }).attributes as Split[]).find((a) => a.key === 'spouse_of')!;
    expect(spouse.current).toEqual([]);
    expect(spouse.history.map((s) => s.object_id)).toEqual([wife]);
    const back = (viewProfile({ entity_id: wife }).incoming as Split[]).find((a) => a.key === 'spouse_of')!;
    expect(back.current).toEqual([]);
    expect(back.history.map((s) => s.subject_id)).toEqual([he]);
  });

  it('keeps a period told as ended out of a timeline range that starts after it was said', () => {
    const he = entity('阿丙');
    const gz = entity('广州', 'place');
    const f = fragment('阿丙 2020 年起住广州，而家已经搬走咗。', '2026-05-01');
    const [id] = say(f, [
      {
        excerpt: '阿丙 2020 年起住广州，而家已经搬走咗',
        subject_id: he,
        kind: 'fact',
        attribute: 'lives_in',
        object_id: gz,
        valid_from: '2020',
        ended: true,
      },
    ]);
    const periods = (from: string) =>
      (viewTimeline({ entity_id: he, from }).periods as Array<{ id: number }>).map((s) => s.id);
    expect(periods('2026-01')).toEqual([id]);
    expect(periods('2026-06')).toEqual([]);
  });

  const own = (id: number, key: string, asOf?: string) =>
    (viewProfile({ entity_id: id, as_of: asOf }).attributes as Split[]).find((a) => a.key === key)!;
  const back = (id: number, key: string, asOf?: string) =>
    (viewProfile({ entity_id: id, as_of: asOf }).incoming as Split[]).find((a) => a.key === key)!;

  it('shows a workplace, school and group told as ended without a date as past on both pages', () => {
    const he = entity('陈乙');
    const oldFirm = entity('旧公司', 'organization');
    const newFirm = entity('新公司', 'organization');
    const school = entity('某大学', 'organization');
    const club = entity('读书会', 'group');
    const f = fragment('陈乙已经从旧公司离职，现在在新公司上班。他已经从某大学退学，也退出了读书会。', '2026-05-01');
    const fact = (excerpt: string, attribute: string, object: number, extra: Record<string, unknown> = {}) => ({
      excerpt,
      subject_id: he,
      kind: 'fact',
      attribute,
      object_id: object,
      ...extra,
    });
    say(f, [
      fact('陈乙已经从旧公司离职', 'works_at', oldFirm, { ended: true }),
      fact('现在在新公司上班', 'works_at', newFirm),
      fact('他已经从某大学退学', 'studied_at', school, { ended: true }),
      fact('也退出了读书会', 'member_of', club, { ended: true }),
    ]);
    const work = own(he, 'works_at');
    expect(work.current.map((s) => s.object_id)).toEqual([newFirm]);
    expect(work.history.map((s) => s.object_id)).toEqual([oldFirm]);
    for (const [key, object] of [
      ['studied_at', school],
      ['member_of', club],
    ] as const) {
      expect(own(he, key).current).toEqual([]);
      expect(own(he, key).history.map((s) => s.object_id)).toEqual([object]);
      expect(back(object, key).current).toEqual([]);
      expect(back(object, key).history.map((s) => s.subject_id)).toEqual([he]);
    }
    expect(back(oldFirm, 'works_at').current).toEqual([]);
    expect(back(oldFirm, 'works_at').history.map((s) => s.subject_id)).toEqual([he]);
    expect(back(newFirm, 'works_at').current.map((s) => s.subject_id)).toEqual([he]);
  });

  it('keeps a workplace current until a year-only end is over', () => {
    const she = entity('周丁');
    const firm = entity('某工厂', 'organization');
    const f = fragment('周丁今年会离开某工厂。', '2026-03-01');
    say(f, [
      {
        excerpt: '周丁今年会离开某工厂',
        subject_id: she,
        kind: 'fact',
        attribute: 'works_at',
        object_id: firm,
        valid_to: '2026',
      },
    ]);
    expect(own(she, 'works_at', '2026-10-04').current.map((s) => s.object_id)).toEqual([firm]);
    expect(back(firm, 'works_at', '2026-10-04').current.map((s) => s.subject_id)).toEqual([she]);
    expect(own(she, 'works_at', '2027-01-02').current).toEqual([]);
    expect(own(she, 'works_at', '2027-01-02').history.map((s) => s.object_id)).toEqual([firm]);
    expect(back(firm, 'works_at', '2027-01-02').history.map((s) => s.subject_id)).toEqual([she]);
  });

  it('lets a later telling of working somewhere again make it current', () => {
    const he = entity('陈乙');
    const firm = entity('旧公司', 'organization');
    const work = (excerpt: string, extra: Record<string, unknown> = {}) => ({
      excerpt,
      subject_id: he,
      kind: 'fact',
      attribute: 'works_at',
      object_id: firm,
      ...extra,
    });
    say(fragment('陈乙已经从旧公司离职。', '2026-03-01'), [work('陈乙已经从旧公司离职', { ended: true })]);
    expect(own(he, 'works_at').current).toEqual([]);
    say(fragment('陈乙又回旧公司上班了。', '2026-06-01'), [work('陈乙又回旧公司上班了')]);
    expect(own(he, 'works_at').current.map((s) => s.object_id)).toEqual([firm]);
    expect(own(he, 'works_at').history).toEqual([]);
  });
});

describe('viewKinship', () => {
  it('derives a term along parent and sibling links, and only a path when a gender is missing', () => {
    const dad = entity('爸爸');
    const aunt = entity('二姑');
    const someone = entity('某亲戚');
    const f = fragment('爸爸是男的。二姑是爸爸的妹妹。某亲戚是爸爸的兄弟姐妹。', '2026-05-01');
    say(f, [
      { excerpt: '爸爸是男的', subject_id: dad, kind: 'fact', attribute: 'parent_of', object_id: me },
      { excerpt: '爸爸是男的', subject_id: dad, kind: 'fact', attribute: 'gender', value: '男', span_start: 0 },
      { excerpt: '二姑是爸爸的妹妹', subject_id: aunt, kind: 'fact', attribute: 'sibling_of', object_id: dad },
      { excerpt: '二姑是爸爸的妹妹', subject_id: aunt, kind: 'fact', attribute: 'addressed_as', value: '二姑' },
      { excerpt: '某亲戚是爸爸的兄弟姐妹', subject_id: someone, kind: 'fact', attribute: 'sibling_of', object_id: dad },
    ]);
    const k = viewKinship({ entity_id: aunt });
    expect((k.derived as { term: string | null }).term).toBe('姑妈');
    const unknown = viewKinship({ entity_id: someone });
    const d = unknown.derived as { term: string | null; path: Array<{ step: string }> };
    expect(d.term).toBeNull();
    expect(d.path.map((s) => s.step)).toEqual(['父亲', '兄弟姐妹']);
  });
});

describe('kinship through a marriage that has ended', () => {
  type Derived = { term: string | null; path: Array<{ entity_id: number; step: string }> } | null;
  const term = (id: number, as_of?: string) => (viewKinship({ entity_id: id, as_of }).derived as Derived)?.term ?? null;
  const reached = (id: number, as_of?: string) => viewKinship({ entity_id: id, as_of }).derived as Derived;

  function inLaws(marriage: Record<string, unknown>, date = '2010-06-01') {
    const wife = entity('林甲');
    const father = entity('林父');
    const brother = entity('林弟');
    const f = fragment('我同林甲结婚。林甲是女的。林父是林甲的爸爸，男的。林弟是林甲的弟弟。', date);
    say(f, [
      { excerpt: '我同林甲结婚', subject_id: me, kind: 'fact', attribute: 'spouse_of', object_id: wife, ...marriage },
      { excerpt: '林甲是女的', subject_id: wife, kind: 'fact', attribute: 'gender', value: '女' },
      { excerpt: '林父是林甲的爸爸', subject_id: father, kind: 'fact', attribute: 'parent_of', object_id: wife },
      { excerpt: '林父是林甲的爸爸，男的', subject_id: father, kind: 'fact', attribute: 'gender', value: '男' },
      { excerpt: '林弟是林甲的弟弟', subject_id: brother, kind: 'fact', attribute: 'sibling_of', object_id: wife },
    ]);
    return { wife, father, brother };
  }

  it('reaches the spouse and her family while the marriage holds', () => {
    const { wife, father, brother } = inLaws({ valid_from: '2010' });
    expect(term(wife)).toBe('妻子');
    expect(term(father)).toBe('岳父');
    expect(reached(brother)?.path.map((s) => s.step)).toEqual(['妻子', '兄弟姐妹']);
  });

  it('stops reaching a former spouse and her family after the dated end of the marriage', () => {
    const { wife, father, brother } = inLaws({ valid_from: '2010', valid_to: '2020-06' });
    expect(term(father, '2019-01-01')).toBe('岳父');
    expect(reached(brother, '2019-01-01')?.path.map((s) => s.step)).toEqual(['妻子', '兄弟姐妹']);
    for (const id of [wife, father, brother]) expect(reached(id)).toBeNull();
  });

  it('keeps a marriage whose end is known only to the year until that year is over', () => {
    const { father } = inLaws({ valid_from: '2010', valid_to: '2025' });
    expect(term(father, '2025-12-31')).toBe('岳父');
    expect(reached(father, '2026-01-01')).toBeNull();
  });

  it('keeps the spouse and in-laws in the default view through the stated end year', () => {
    const year = String(new Date().getUTCFullYear());
    const { wife, father } = inLaws({ valid_from: '2010', valid_to: year });
    expect(term(wife)).toBe('妻子');
    expect(viewProfile({ entity_id: father }).kinship).toMatchObject({ term: '岳父' });
    expect(reached(father, `${Number(year) + 1}-01-01`)).toBeNull();
  });

  it('lets the latest telling decide: a divorce told later ends it, a remarriage told after that restores it', () => {
    const { wife, father, brother } = inLaws({ valid_from: '2010' });
    const split = fragment('我同林甲已经离婚', '2026-05-01');
    say(split, [
      {
        excerpt: '我同林甲已经离婚',
        subject_id: wife,
        kind: 'fact',
        attribute: 'spouse_of',
        object_id: me,
        ended: true,
      },
    ]);
    expect(term(father, '2026-04-30')).toBe('岳父');
    for (const id of [wife, father, brother]) expect(reached(id, '2026-05-01')).toBeNull();
    const back = fragment('我同林甲复婚了', '2026-08-01');
    say(back, [
      {
        excerpt: '我同林甲复婚了',
        subject_id: me,
        kind: 'fact',
        attribute: 'spouse_of',
        object_id: wife,
        valid_from: '2026-07',
      },
    ]);
    expect(term(father, '2026-08-01')).toBe('岳父');
    expect(term(wife, '2026-08-01')).toBe('妻子');
  });

  it('does not reach an ex-spouse of a relative through that ended marriage', () => {
    const dad = entity('爸爸');
    const aunt = entity('姑妈');
    const exUncle = entity('前姑父');
    const f = fragment('爸爸是男的。姑妈是爸爸的姐姐，是女的。前姑父同姑妈早就离婚，是男的。', '2026-05-01');
    say(f, [
      { excerpt: '爸爸是男的', subject_id: dad, kind: 'fact', attribute: 'parent_of', object_id: me },
      { excerpt: '爸爸是男的', subject_id: dad, kind: 'fact', attribute: 'gender', value: '男', span_start: 0 },
      { excerpt: '姑妈是爸爸的姐姐', subject_id: aunt, kind: 'fact', attribute: 'sibling_of', object_id: dad },
      { excerpt: '姑妈是爸爸的姐姐，是女的', subject_id: aunt, kind: 'fact', attribute: 'gender', value: '女' },
      {
        excerpt: '前姑父同姑妈早就离婚',
        subject_id: exUncle,
        kind: 'fact',
        attribute: 'spouse_of',
        object_id: aunt,
        ended: true,
      },
      { excerpt: '前姑父同姑妈早就离婚，是男的', subject_id: exUncle, kind: 'fact', attribute: 'gender', value: '男' },
    ]);
    expect(term(aunt)).toBe('姑妈');
    expect(reached(exUncle)).toBeNull();
  });
});

describe('viewOccurrence, viewTimeline and viewDay', () => {
  it('groups an occurrence’s statements by telling and lists it on the timeline and its day', () => {
    const f1 = fragment('模拟卷 128 分。我第一次用日语打电话。', '2026-08-12');
    const f2 = fragment('昨天分数说错了，是 138。', '2026-08-13');
    const [a, , call] = say(f1, [
      { excerpt: '模拟卷 128 分', subject_id: me, kind: 'happened', valid_from: '2026-08-12' },
      { excerpt: '模拟卷', subject_id: me, kind: 'fact', span_start: 0 },
      { excerpt: '我第一次用日语打电话', subject_id: me, kind: 'happened', valid_from: '2026-08-05' },
    ]) as [number, number, number];
    const [fix] = say(f2, [
      { excerpt: '是 138', subject_id: me, kind: 'happened', valid_from: '2026-08-12', corrects: a },
    ]) as [number];
    const trip = addOccurrence({ title: '备考', date: '2026-08', statementIds: [], reason: 'r' }, 'test').id;
    const exam = addOccurrence({ title: '模拟卷', date: '2026-08-12', statementIds: [a, fix], reason: 'r' }, 'test').id;
    setOccurrenceParent({ occurrenceId: exam, parentId: trip, reason: 'r' }, 'test');

    const o = viewOccurrence({ occurrence_id: exam });
    expect((o.tellings as Array<{ said_at: string }>).map((t) => t.said_at)).toEqual(['2026-08-12', '2026-08-13']);
    expect(o.parent).toMatchObject({ id: trip });
    expect(o.links).toEqual([{ from_id: fix, to_id: a, kind: 'corrects' }]);

    const t = viewTimeline({ from: '2026-08', to: '2026-08' });
    expect((t.occurrences as Array<{ id: number }>).map((x) => x.id)).toEqual([trip, exam]);
    expect((t.unfiled as Array<{ id: number }>).map((x) => x.id)).toEqual([call]);

    const d = viewDay({ date: '2026-08-12' });
    expect(d.next).toBe('2026-08-13');
    expect((d.fragments as Array<{ statements: unknown[] }>)[0]?.statements).toHaveLength(3);
    expect(d.occurrences).toEqual([{ id: exam, title: '模拟卷' }]);
  });

  it('lists an occurrence’s parts as timeline rows, in the order they happened', () => {
    const friend = entity('同学');
    const city = entity('京都', 'place');
    const camp = addOccurrence({ title: '集训', date: null, statementIds: [], reason: 'r' }, 'test').id;
    const arrive = addOccurrence({ title: '抵达', date: null, statementIds: [], reason: 'r' }, 'test').id;
    const trip = addOccurrence({ title: '去京都', date: null, statementIds: [], reason: 'r' }, 'test').id;
    const later = addOccurrence({ title: '以后再说', date: null, statementIds: [], reason: 'r' }, 'test').id;
    for (const part of [trip, later, arrive])
      setOccurrenceParent({ occurrenceId: part, parentId: camp, reason: 'r' }, 'test');
    say(fragment('抵达后第二天安顿好。', '2026-08-05'), [
      { excerpt: '抵达', subject_id: me, kind: 'happened', occurrence_id: arrive, valid_from: '2026-08-03' },
      { excerpt: '安顿好', subject_id: me, kind: 'happened', occurrence_id: arrive, valid_from: '2026-08-04' },
    ]);
    say(fragment('和同学去京都。', '2026-08-10'), [
      {
        excerpt: '和同学去京都',
        subject_id: me,
        object_id: friend,
        kind: 'happened',
        occurrence_id: trip,
        valid_from: '2026-08-10',
      },
      { excerpt: '京都', subject_id: trip, attribute: 'located_in', object_id: city, kind: 'fact' },
    ]);
    say(fragment('又说起京都。', '2026-08-20'), [
      { excerpt: '又说起京都', subject_id: me, kind: 'happened', occurrence_id: trip, valid_from: '2026-08-10' },
    ]);

    const parts = viewOccurrence({ occurrence_id: camp }).parts as Array<Record<string, unknown>>;
    expect(parts.map((p) => p.id)).toEqual([arrive, trip, later]);
    const fixed = addOccurrence({ title: '改过日期', date: null, statementIds: [], reason: 'r' }, 'test').id;
    setOccurrenceParent({ occurrenceId: fixed, parentId: camp, reason: 'r' }, 'test');
    const [wrong] = say(fragment('改过日期那天。', '2026-08-21'), [
      { excerpt: '改过日期', subject_id: me, kind: 'happened', occurrence_id: fixed, valid_from: '2026-08-01' },
    ]) as [number];
    say(fragment('其实是十二号。', '2026-08-22'), [
      {
        excerpt: '其实是十二号',
        subject_id: me,
        kind: 'happened',
        occurrence_id: fixed,
        valid_from: '2026-08-12',
        corrects: wrong,
      },
    ]);
    const corrected = (viewOccurrence({ occurrence_id: camp }).parts as Array<Record<string, unknown>>).find(
      (p) => p.id === fixed,
    );
    expect(corrected).toMatchObject({ date: '2026-08-12', time: { from: '2026-08-12', to: '2026-08-12' } });
    expect(parts[0]).toMatchObject({
      title: '抵达',
      date: '2026-08-03',
      time: { from: '2026-08-03', to: '2026-08-04' },
      statements: 2,
      place: null,
      parts: 0,
    });
    expect(parts[0]).not.toHaveProperty('tellings');
    expect(parts[1]).toMatchObject({
      date: '2026-08-10',
      time: { from: '2026-08-10', to: '2026-08-10' },
      statements: 2,
      place: { id: city, name: '京都' },
    });
    expect(parts[1].people).toEqual(expect.arrayContaining([{ id: friend, name: '同学' }]));
    expect(parts[2]).toMatchObject({ date: null, time: null, statements: 0, people: [] });
    const before = viewOccurrence({ occurrence_id: camp, as_of: '2026-08-12' }).parts as Array<Record<string, unknown>>;
    expect(before[1]).toMatchObject({ id: trip, statements: 1 });
  });

  it('is reachable as read ops returning JSON', () => {
    const res = applyReadOp({ op: 'view-day', argv: ['{"date":"2026-08-12"}'] });
    expect(res.ok).toBe(true);
    const bad = applyReadOp({ op: 'view-profile', argv: ['{"entity_id":"x"}'] });
    expect(bad.ok).toBe(false);
  });
});

describe('profile counts and sections', () => {
  type Row = Record<string, unknown>;
  const section = (entity_id: number, name: string, extra: Record<string, unknown> = {}) =>
    viewProfileSection({ entity_id, section: name, ...extra });
  const ids = (rows: unknown) => (rows as Row[]).map((r) => r.id);
  const told = (date: string, items: Array<Record<string, unknown>>) =>
    say(fragment(items.map((i) => i.excerpt).join('。'), date), items);
  const allPages = (entity_id: number, name: string, limit: number, extra: Record<string, unknown> = {}) => {
    const seen: unknown[] = [];
    for (let offset = 0; ; offset += limit) {
      const page = section(entity_id, name, { ...extra, limit, offset });
      seen.push(...ids(page.rows));
      if (!page.has_more) return { seen, total: page.total };
    }
  };

  it('has zero counts and empty pages for an entity with nothing said', () => {
    const quiet = entity('寡言者');
    const profile = viewProfile({ entity_id: quiet });
    expect(profile.counts).toEqual({ fact: 0, happened: 0, view: 0, plan: 0, mentioned_in: 0, occurrences: 0 });
    for (const name of ['fact', 'happened', 'view', 'plan', 'mentioned_in', 'occurrences']) {
      expect(section(quiet, name)).toMatchObject({
        view: 'profile-section',
        entity_id: quiet,
        section: name,
        as_of: null,
        rows: [],
        total: 0,
        limit: 30,
        offset: 0,
        has_more: false,
      });
    }
  });

  it('counts every kind under the profile rules and pages each without repeats or gaps', () => {
    const person = entity('多话者');
    const friend = entity('朋友');
    const written = told('2026-03-01', [
      ...Array.from({ length: 5 }, (_, i) => ({ excerpt: `事实${i}`, subject_id: person, kind: 'fact' })),
      ...Array.from({ length: 7 }, (_, i) => ({ excerpt: `看法${i}`, subject_id: person, kind: 'view' })),
      { excerpt: '大家叫他阿多', subject_id: person, kind: 'fact', attribute: 'name', value: '阿多' },
      { excerpt: '朋友说起他', subject_id: friend, kind: 'happened', object_id: person },
    ]);
    const facts = written.slice(0, 5);
    const views = written.slice(5, 12);
    const profile = viewProfile({ entity_id: person, limit: 5 });
    expect(profile.counts).toEqual({ fact: 5, happened: 0, view: 7, plan: 0, mentioned_in: 1, occurrences: 0 });
    expect(section(person, 'fact', { limit: 5 }).rows).toEqual(profile.facts);
    expect(section(person, 'view', { limit: 5 }).rows).toEqual(profile.views);
    expect(section(person, 'mentioned_in').rows).toEqual(profile.mentioned_in);
    expect(section(person, 'fact', { limit: 5 })).toMatchObject({ total: 5, has_more: false });
    const pages = allPages(person, 'view', 3);
    expect(pages.total).toBe(7);
    expect(pages.seen).toEqual([...views].reverse());
    expect(ids(section(person, 'fact').rows)).toEqual([...facts].reverse());
    expect(section(person, 'view', { limit: 3, offset: 30 })).toMatchObject({ rows: [], total: 7, has_more: false });
  });

  it('keeps deprecated statements out of the kinds but in the mentions, judged on the day', () => {
    const person = entity('被纠正者');
    const teller = entity('讲述人');
    const [oldFact, oldMention] = told('2026-01-10', [
      { excerpt: '老说法', subject_id: person, kind: 'fact' },
      { excerpt: '提到他', subject_id: teller, kind: 'happened', object_id: person },
    ]);
    told('2026-03-10', [
      { excerpt: '新说法', subject_id: person, kind: 'fact', corrects: oldFact },
      { excerpt: '改口', subject_id: teller, kind: 'happened', object_id: person, corrects: oldMention },
      { excerpt: '后来的计划', subject_id: person, kind: 'plan' },
    ]);
    const now = viewProfile({ entity_id: person }).counts as Row;
    expect(now).toMatchObject({ fact: 1, plan: 1, mentioned_in: 2 });
    expect(ids(section(person, 'fact').rows)).not.toContain(oldFact);
    expect(ids(section(person, 'mentioned_in').rows)).toContain(oldMention);
    const then = viewProfile({ entity_id: person, as_of: '2026-02-01' }).counts as Row;
    expect(then).toMatchObject({ fact: 1, plan: 0, mentioned_in: 1 });
    expect(section(person, 'fact', { as_of: '2026-02-01' })).toMatchObject({
      as_of: '2026-02-01',
      total: 1,
      rows: [expect.objectContaining({ id: oldFact, rank: 'normal' })],
    });
    expect(section(person, 'plan', { as_of: '2026-02-01' }).total).toBe(0);
  });

  it('pages occurrences by latest telling, then id, and counts them like the profile', () => {
    const person = entity('参与者');
    const occ = [1, 2, 3].map(
      (n) => addOccurrence({ title: `聚会${n}`, date: `2026-04-0${n}`, statementIds: [], reason: '分组' }, 'test').id,
    );
    told('2026-04-10', [{ excerpt: '去了聚会1', subject_id: person, kind: 'happened', occurrence_id: occ[0] }]);
    told('2026-04-20', [
      { excerpt: '去了聚会2', subject_id: person, kind: 'happened', occurrence_id: occ[1] },
      { excerpt: '去了聚会3', subject_id: entity('别人'), kind: 'happened', object_id: person, occurrence_id: occ[2] },
    ]);
    const profile = viewProfile({ entity_id: person });
    expect((profile.counts as Row).occurrences).toBe(3);
    expect(ids(profile.occurrences)).toEqual([occ[2], occ[1], occ[0]]);
    expect(section(person, 'occurrences').rows).toEqual(profile.occurrences);
    expect(allPages(person, 'occurrences', 1)).toEqual({ seen: [occ[2], occ[1], occ[0]], total: 3 });
    expect(section(person, 'occurrences', { as_of: '2026-04-15' })).toMatchObject({
      total: 1,
      rows: [{ id: occ[0], title: '聚会1', date: '2026-04-01', statements: 1, last_said: '2026-04-10' }],
    });
  });

  it('answers for a merged entity as the one it was merged into', () => {
    const person = entity('现存的人');
    const merged = entity('合并掉的人');
    told('2026-05-01', [{ excerpt: '一件事', subject_id: person, kind: 'fact' }]);
    getWritableDb().prepare('UPDATE entities SET merged_into = ? WHERE id = ?').run(person, merged);
    expect(section(merged, 'fact')).toMatchObject({ entity_id: person, total: 1 });
    expect((viewProfile({ entity_id: merged }).counts as Row).fact).toBe(1);
  });

  it('refuses unknown sections, bad pages and impossible days as invalid input', () => {
    const person = entity('校验');
    for (const filter of [
      { entity_id: person, section: 'gossip' },
      { entity_id: person, section: 'fact', limit: 0 },
      { entity_id: person, section: 'fact', limit: 201 },
      { entity_id: person, section: 'fact', limit: '30' },
      { entity_id: person, section: 'fact', offset: -1 },
      { entity_id: person, section: 'fact', as_of: '2026-02-31' },
      { entity_id: person, section: 'fact', as_of: '2026-2-3' },
    ]) {
      expect(applyReadOp({ op: 'view-profile-section', argv: [JSON.stringify(filter)] })).toMatchObject({
        ok: false,
        code: 'CHRONICLE_INVALID_INPUT',
      });
    }
    expect(
      applyReadOp({ op: 'view-profile', argv: [JSON.stringify({ entity_id: person, as_of: '2026-02-31' })] }),
    ).toMatchObject({ ok: false, code: 'CHRONICLE_INVALID_INPUT' });
    expect(applyReadOp({ op: 'view-profile-section', argv: ['{"entity_id":999999,"section":"fact"}'] })).toMatchObject({
      ok: false,
      code: 'CHRONICLE_NOT_FOUND',
    });
    expect(
      applyReadOp({ op: 'view-profile-section', argv: [JSON.stringify({ entity_id: person, section: 'plan' })] }),
    ).toMatchObject({ ok: true });
  });

  it('reads sections through the statement indexes, never a full scan of statements', () => {
    const db = getWritableDb();
    const plan = (sql: string, params: unknown) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params) as Array<{ detail: string }>).map((r) => r.detail);
    const fullScan = (details: string[]) => details.filter((d) => /^SCAN s\b|^SCAN statements\b/.test(d));
    const asOf = '9999-12-31';
    for (const sql of [profileOccurrenceSql.page(), profileOccurrenceSql.count()]) {
      const details = plan(sql, { entity: 2, as_of: asOf, limit: 30, offset: 0 });
      expect(fullScan(details)).toEqual([]);
      expect(details.join('\n')).toMatch(/idx_statements_subject|idx_statements_object/);
    }
    const own = plan(`${STATEMENT_SELECT(asOf)} AND s.subject_id = ? AND s.attribute IS NULL AND s.kind = 'fact'`, [2]);
    expect(fullScan(own)).toEqual([]);
    const mentions = plan(`${STATEMENT_SELECT(asOf)} AND s.object_id = ? AND s.subject_id != ?`, [2, 2]);
    expect(fullScan(mentions)).toEqual([]);
  });
});

describe('a collective reaches its members', () => {
  function collective() {
    const member = entity('甲某');
    const group = entity('读书小组', 'group');
    const f = fragment('甲某是读书小组的。读书小组去了示例镇。', '2026-03-01');
    say(f, [
      { excerpt: '甲某是读书小组的', subject_id: member, kind: 'fact', attribute: 'member_of', object_id: group },
    ]);
    return { member, group, f };
  }
  const titles = (r: Record<string, unknown>) => (r.occurrences as Array<{ title: string }>).map((o) => o.title);
  const contents = (r: Record<string, unknown>) => (r.happened as Array<{ excerpt: string }>).map((o) => o.excerpt);

  it('lists the events on the member, with totals that match the pages', () => {
    const { member, group, f } = collective();
    const occurrence = addOccurrence(
      { title: '示例镇之行', date: '2026-02-01', statementIds: [], reason: '分组' },
      'test',
    ).id;
    say(f, [
      {
        excerpt: '读书小组去了示例镇',
        subject_id: group,
        kind: 'happened',
        occurrence_id: occurrence,
        valid_from: '2026-02-01',
      },
    ]);
    const profile = viewProfile({ entity_id: member });
    expect(titles(profile)).toEqual(['示例镇之行']);
    expect(contents(profile)).toEqual(['读书小组去了示例镇']);
    expect((profile.counts as { occurrences: number; happened: number }).occurrences).toBe(1);
    expect((profile.counts as { occurrences: number; happened: number }).happened).toBe(1);
    const page = viewProfileSection({ entity_id: member, section: 'happened' });
    expect(page.total).toBe(1);
    const timeline = viewTimeline({ entity_id: member });
    expect((timeline.occurrences as Array<{ people: Array<{ id: number }> }>)[0]!.people.map((p) => p.id)).toEqual(
      expect.arrayContaining([group, member]),
    );
    expect((viewOccurrence({ occurrence_id: occurrence }).people as Array<{ id: number }>).map((p) => p.id)).toEqual(
      expect.arrayContaining([group, member]),
    );
  });

  it('reaches a member named after the event was told', () => {
    const group = entity('读书小组', 'group');
    const early = fragment('读书小组开会。', '2026-01-01');
    say(early, [{ excerpt: '读书小组开会', subject_id: group, kind: 'happened' }]);
    const member = entity('甲某');
    expect(contents(viewProfile({ entity_id: member }))).toEqual([]);
    const later = fragment('甲某是读书小组的。', '2026-03-01');
    say(later, [
      { excerpt: '甲某是读书小组的', subject_id: member, kind: 'fact', attribute: 'member_of', object_id: group },
    ]);
    expect(contents(viewProfile({ entity_id: member }))).toEqual(['读书小组开会']);
  });

  it('tells a collective with members from a generic one by structure alone', () => {
    const { group } = collective();
    expect(viewProfile({ entity_id: group }).collective).toEqual({ kind: 'named', members: 1 });
    const generic = entity('张三和李四', 'group');
    expect(viewProfile({ entity_id: generic }).collective).toEqual({ kind: 'generic', members: 0 });
    expect(viewProfile({ entity_id: entity('乙某') }).collective).toBeNull();
  });

  it('keeps views, attributes and organizations out, and respects when the membership held', () => {
    const member = entity('甲某');
    const group = entity('读书小组', 'group');
    const company = entity('示例公司', 'organization');
    const f = fragment('加入小组。入职公司。小组觉得好。公司搬家。一月开会。三月开会。五月开会。', '2026-06-01');
    say(f, [
      {
        excerpt: '加入小组',
        subject_id: member,
        kind: 'fact',
        attribute: 'member_of',
        object_id: group,
        valid_from: '2026-02',
        valid_to: '2026-04',
      },
      { excerpt: '入职公司', subject_id: member, kind: 'fact', attribute: 'member_of', object_id: company },
      { excerpt: '小组觉得好', subject_id: group, kind: 'view' },
      { excerpt: '公司搬家', subject_id: company, kind: 'happened' },
      { excerpt: '一月开会', subject_id: group, kind: 'happened', valid_from: '2026-01-15' },
      { excerpt: '三月开会', subject_id: group, kind: 'happened', valid_from: '2026-03' },
      { excerpt: '五月开会', subject_id: group, kind: 'happened', valid_from: '2026-05-01' },
    ]);
    const profile = viewProfile({ entity_id: member });
    expect(contents(profile)).toEqual(['三月开会']);
    expect((profile.views as unknown[]).length).toBe(0);
  });

  it('stops at a membership the latest telling ended', () => {
    const member = entity('甲某');
    const group = entity('读书小组', 'group');
    const joined = fragment('甲某在小组。', '2026-01-01');
    say(joined, [
      { excerpt: '甲某在小组', subject_id: member, kind: 'fact', attribute: 'member_of', object_id: group },
    ]);
    const left = fragment('甲某退出小组。小组春游。小组秋游。', '2026-06-01');
    say(left, [
      {
        excerpt: '甲某退出小组',
        subject_id: member,
        kind: 'fact',
        attribute: 'member_of',
        object_id: group,
        ended: true,
      },
      { excerpt: '小组春游', subject_id: group, kind: 'happened', valid_from: '2026-04' },
      { excerpt: '小组秋游', subject_id: group, kind: 'happened', valid_from: '2026-09' },
    ]);
    expect(contents(viewProfile({ entity_id: member }))).toEqual(['小组春游']);
  });

  it('dates an event by its occurrence title when its statement has no date', () => {
    const member = entity('甲某');
    const group = entity('读书小组', 'group');
    const f = fragment('加入小组。一月聚餐。三月聚餐。', '2026-06-01');
    const january = addOccurrence(
      { title: '一月聚餐', date: '2026-01-15', statementIds: [], reason: '分组' },
      'test',
    ).id;
    const march = addOccurrence({ title: '三月聚餐', date: '2026-03-15', statementIds: [], reason: '分组' }, 'test').id;
    say(f, [
      {
        excerpt: '加入小组',
        subject_id: member,
        kind: 'fact',
        attribute: 'member_of',
        object_id: group,
        valid_from: '2026-02',
        valid_to: '2026-04',
      },
      { excerpt: '一月聚餐', subject_id: group, kind: 'happened', occurrence_id: january },
      { excerpt: '三月聚餐', subject_id: group, kind: 'happened', occurrence_id: march },
    ]);
    const profile = viewProfile({ entity_id: member });
    expect(titles(profile)).toEqual(['三月聚餐']);
    expect(contents(profile)).toEqual(['三月聚餐']);
    expect((profile.counts as { occurrences: number }).occurrences).toBe(1);
    const timeline = viewTimeline({ entity_id: member });
    expect((timeline.occurrences as Array<{ title: string }>).map((o) => o.title)).toEqual(['三月聚餐']);
    const people = (id: number) =>
      (viewOccurrence({ occurrence_id: id }).people as Array<{ id: number }>).map((p) => p.id);
    expect(people(january)).not.toContain(member);
    expect(people(march)).toContain(member);
    const all = viewTimeline({}).occurrences as Array<{ title: string; people: Array<{ id: number }> }>;
    expect(all.find((o) => o.title === '一月聚餐')!.people.map((p) => p.id)).not.toContain(member);
    expect(all.find((o) => o.title === '三月聚餐')!.people.map((p) => p.id)).toContain(member);
  });

  it('counts a membership as ended from the day it was said, even with a coarse valid_to', () => {
    const member = entity('甲某');
    const group = entity('读书小组', 'group');
    const f = fragment('甲某今年退出小组。小组春游。小组秋游。', '2026-06-01');
    say(f, [
      {
        excerpt: '甲某今年退出小组',
        subject_id: member,
        kind: 'fact',
        attribute: 'member_of',
        object_id: group,
        valid_to: '2026',
        ended: true,
      },
      { excerpt: '小组春游', subject_id: group, kind: 'happened', valid_from: '2026-04' },
      { excerpt: '小组秋游', subject_id: group, kind: 'happened', valid_from: '2026-09' },
    ]);
    expect(contents(viewProfile({ entity_id: member }))).toEqual(['小组春游']);
  });

  it('drives member queries from the statement indexes, not from every entity', () => {
    const { member } = collective();
    const db = getWritableDb();
    const asOf = '9999-12-31';
    const windowed = { personId: member, person: '甲某', from: '2026-01-01', to: '2026-12-31' };
    const memberships = [2, 3, 4, 5].map((groupId) => ({ ...windowed, groupId }));
    const plan = (sql: string, params: Record<string, unknown> = {}) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params) as Array<{ detail: string }>).map((r) => r.detail);
    const occurrenceParams = { entity: member, as_of: asOf, limit: 30, offset: 0 };
    for (const details of [
      plan(profileOccurrenceSql.page(memberships), occurrenceParams),
      plan(profileOccurrenceSql.count(memberships), { entity: member, as_of: asOf }),
      plan(collectiveHappenedSql(memberships, asOf)),
    ]) {
      const text = details.join('\n');
      expect(text).toMatch(/MULTI-INDEX OR/);
      expect(text).toMatch(/idx_statements_subject/);
      expect(text).toMatch(/idx_statements_object/);
      expect(text).not.toMatch(/idx_entities_merged_into|idx_statements_occurrence/);
      expect(details.filter((d) => /^SCAN (s|statements)\b/.test(d))).toEqual([]);
    }
  });
});
