import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _resetConnectionForTest, configureConnectionForTest, getReadonlyDb } from '../db/connection.js';
import { writeMigratedChronicleDb } from '../db/test-support.js';
import { runGroundingGate } from './chronicle-grounding.js';

function initChronicle(dir: string): string {
  const dbPath = path.join(dir, 'chronicle.db');
  writeMigratedChronicleDb(dbPath);
  return dbPath;
}

function addEntity(
  dbPath: string,
  canonical: string,
  display: string,
  aliases: string[] = [],
  type = 'person',
): number {
  const db = new Database(dbPath);
  try {
    return Number(
      db
        .prepare(`INSERT INTO entities (type, canonical_name, display_name, aliases) VALUES (?, ?, ?, ?)`)
        .run(type, canonical, display, JSON.stringify(aliases)).lastInsertRowid,
    );
  } finally {
    db.close();
  }
}

function entitiesOf(payload: string): Array<Record<string, unknown>> {
  const m = payload.match(/<grounded_facts>(.*)<\/grounded_facts>/s);
  return m ? (JSON.parse(m[1]).entities as Array<Record<string, unknown>>) : [];
}

function statement(
  db: Database.Database,
  subject: number,
  fields: Record<string, unknown> = {},
  basisId?: number,
): number {
  const content = String(fields.content ?? '陈述事实');
  const date = String(fields.said_at ?? '2026-09-01');
  const fragment = db
    .prepare('INSERT INTO fragments (raw_text, conversation_date, created_at) VALUES (?, ?, ?)')
    .run(content, date, `${date}T10:00:00Z`).lastInsertRowid;
  const row = {
    fragment_id: fragment,
    span_start: 0,
    span_end: content.length,
    excerpt: content,
    subject_id: subject,
    kind: 'fact',
    content,
    holder_id: 1,
    said_at: date,
    created_at: `${date}T10:00:00Z`,
    created_by: 'migration-fixture',
    ...fields,
  };
  const id = Number(
    db
      .prepare(
        `INSERT INTO statements (${Object.keys(row).join(',')}) VALUES (${Object.keys(row)
          .map(() => '?')
          .join(',')})`,
      )
      .run(...Object.values(row)).lastInsertRowid,
  );
  if (fields.rank && fields.rank !== 'normal') {
    if (!basisId) throw new Error('rank changes require a source-grounded correction');
    db.prepare(
      `INSERT INTO statement_rank_changes
      (statement_id, old_rank, new_rank, basis_statement_id, effective_at, changed_by, changed_at, reason)
      VALUES (?, 'normal', ?, ?, ?, 'migration-fixture', ?, '用户更正')`,
    ).run(id, fields.rank, basisId, date, `${date}T10:00:00Z`);
  }
  return id;
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-grounding-test-'));
});

afterEach(() => {
  _resetConnectionForTest();
  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true });
});

describe('runGroundingGate', () => {
  it('reads live statements only, leaves retracted and deprecated ones out, and does not change the global DB', () => {
    const dbPath = initChronicle(tmpDir);
    const person = addEntity(dbPath, '陈先生', '陈先生');
    const occasion = addEntity(dbPath, '探亲（2026-08-01）', '探亲', [], 'occurrence');
    const oldOccasion = addEntity(dbPath, '旧事（2026-07-01）', '旧事', [], 'occurrence');
    const db = new Database(dbPath);
    db.pragma('foreign_keys = ON');
    const gender = statement(db, person, { attribute: 'gender', value: '男' });
    statement(db, person, { attribute: 'gender', value: '女', rank: 'deprecated', content: '旧性别' }, gender);
    statement(db, person, { attribute: 'parent_of', object_id: 1 });
    const view = statement(db, person, { kind: 'view', content: '可靠', holder_id: person });
    statement(db, person, { kind: 'view', content: '撤回看法', retracted_at: '2026-09-02' });
    statement(db, person, { kind: 'view', content: '废弃看法', rank: 'deprecated' }, view);
    const happened = statement(db, person, { kind: 'happened', occurrence_id: occasion, valid_from: '2026-08-01' });
    statement(db, person, { kind: 'happened', occurrence_id: oldOccasion, rank: 'deprecated' }, happened);
    statement(db, person, { kind: 'happened', occurrence_id: oldOccasion, retracted_at: '2026-09-02' });
    const before = db.prepare('SELECT * FROM statements ORDER BY id').all();
    db.close();

    const globalDir = path.join(tmpDir, 'global');
    fs.mkdirSync(globalDir);
    const globalPath = initChronicle(globalDir);
    addEntity(globalPath, '错误全局', '错误全局');
    configureConnectionForTest({ dbPath: globalPath });
    const globalReader = getReadonlyDb();

    const result = runGroundingGate('陈先生', dbPath);
    expect(result.entityIds).toEqual([person]);
    expect(entitiesOf(result.payload)[0]).toMatchObject({
      attributes: expect.arrayContaining([{ key: 'gender', label: '性别', values: ['男'], conflict: false }]),
      gender: { value: '男', source: 'statement' },
      kinship: { term: '父亲' },
      recent_views: [{ content: '可靠', holder_id: person, holder: '陈先生', said_at: '2026-09-01' }],
      recent_occurrences: [{ title: '探亲', date: '2026-08-01' }],
    });
    for (const forbidden of ['撤回看法', '废弃看法', '旧事', '错误全局'])
      expect(result.payload).not.toContain(forbidden);
    expect(getReadonlyDb()).toBe(globalReader);
    const reader = new Database(dbPath, { readonly: true, fileMustExist: true });
    expect(reader.prepare('SELECT * FROM statements ORDER BY id').all()).toEqual(before);
    reader.close();
  });

  it('keeps unknown kinship as a path and excludes occurrences from literal matches', () => {
    const dbPath = initChronicle(tmpDir);
    const person = addEntity(dbPath, '某亲戚', '某亲戚');
    addEntity(dbPath, '某亲戚聚会（2026-09-01）', '某亲戚聚会', [], 'occurrence');
    addEntity(dbPath, '探亲（2026-09-01）', '探亲', [], 'occurrence');
    const db = new Database(dbPath);
    statement(db, person, { attribute: 'parent_of', object_id: 1 });
    db.close();
    const result = runGroundingGate('某亲戚聚会', dbPath);
    expect(result.entityIds).toEqual([person]);
    expect(entitiesOf(result.payload)[0]).toMatchObject({ kinship: { term: null, path: [{ step: '父母' }] } });
    expect(runGroundingGate('探亲', dbPath).entityIds).toEqual([]);
  });

  it('caps current attributes at six and retains conflicting fixed values', () => {
    const dbPath = initChronicle(tmpDir);
    const person = addEntity(dbPath, '小陈', '小陈');
    const db = new Database(dbPath);
    for (const key of ['name', 'birth_date', 'death_date', 'birth_order', 'occupation', 'gender', 'addressed_as'])
      statement(db, person, { attribute: key, value: key === 'gender' ? '男' : '一' });
    statement(db, person, { attribute: 'gender', value: '女' });
    db.close();
    const card = entitiesOf(runGroundingGate('小陈', dbPath).payload)[0];
    expect(card.attributes).toHaveLength(6);
    expect(card.attributes).toContainEqual({ key: 'gender', label: '性别', values: ['女', '男'], conflict: true });
  });

  it('takes the latest three views with their holders and latest two occurrences', () => {
    const dbPath = initChronicle(tmpDir);
    const person = addEntity(dbPath, '小陈', '小陈');
    const occasions = ['甲事', '乙事', '丙事'].map((title, i) =>
      addEntity(dbPath, `${title}（2026-08-0${i + 1}）`, title, [], 'occurrence'),
    );
    const db = new Database(dbPath);
    for (let i = 1; i <= 4; i++)
      statement(db, person, {
        kind: 'view',
        content: `看法${i}`,
        said_at: `2026-09-0${i}`,
        holder_id: i === 4 ? null : 1,
      });
    for (let i = 0; i < 3; i++)
      statement(db, 1, {
        kind: 'happened',
        object_id: person,
        occurrence_id: occasions[i],
        said_at: `2026-09-0${i + 1}`,
      });
    db.close();
    const card = entitiesOf(runGroundingGate('小陈', dbPath).payload)[0];
    expect(card.recent_views).toEqual([
      { content: '看法4', said_at: '2026-09-04', holder_id: null, holder: null },
      { content: '看法3', said_at: '2026-09-03', holder_id: 1, holder: '我' },
      { content: '看法2', said_at: '2026-09-02', holder_id: 1, holder: '我' },
    ]);
    expect(card.recent_occurrences).toEqual([
      { title: '丙事', date: '2026-08-03' },
      { title: '乙事', date: '2026-08-02' },
    ]);
  });

  it('grounds only the entity whose name or alias appears in the message', () => {
    const dbPath = initChronicle(tmpDir);
    const waigong = addEntity(dbPath, '示例黄', '外公', ['示例黄', '外公']);
    const yeye = addEntity(dbPath, '示例午', '爷爷', ['示例午', '爷爷', '阿公']);

    const result = runGroundingGate('阿公昨天去书店了', dbPath);

    expect(result.entityIds).toEqual([yeye]);
    expect(result.entityIds).not.toContain(waigong);
    expect(entitiesOf(result.payload)[0]).toMatchObject({ id: yeye, matched: '阿公' });
  });

  it('does not match on single shared characters', () => {
    const dbPath = initChronicle(tmpDir);
    addEntity(dbPath, '示例园', '示例园', [], 'place');
    addEntity(dbPath, '示例国风书店', '示例国风书店', [], 'organization');

    const result = runGroundingGate('示例花园里举办国庆读书会', dbPath);

    expect(result.payload).toBe('<grounded_facts/>');
  });

  it('ignores one-character names such as the self entity 我', () => {
    const dbPath = initChronicle(tmpDir);
    expect(runGroundingGate('我今天很累', dbPath).entityIds).toEqual([]);
  });

  it('does not resolve kinship words or pronouns to a kinship-named entity', () => {
    const dbPath = initChronicle(tmpDir);
    addEntity(dbPath, '示例申', '妹妹', ['示例申', '申申', '妹妹']);

    expect(runGroundingGate('她是表妹', dbPath).entityIds).toEqual([]);
  });

  it('prefers the longest name at a position', () => {
    const dbPath = initChronicle(tmpDir);
    const short = addEntity(dbPath, '示例巳', '示例巳');
    const long = addEntity(dbPath, '敬示例巳', '敬示例巳');

    expect(runGroundingGate('昨天敬示例巳来了', dbPath).entityIds).toEqual([long]);
    expect(runGroundingGate('昨天示例巳来了', dbPath).entityIds).toEqual([short]);
  });

  it('lists an entity once when several of its names appear', () => {
    const dbPath = initChronicle(tmpDir);
    const id = addEntity(dbPath, '阿里巴巴', '阿里巴巴', ['阿里'], 'organization');

    const result = runGroundingGate('阿里星邀请，阿里巴巴又发邮件', dbPath);

    expect(result.entityIds).toEqual([id]);
    expect(entitiesOf(result.payload)[0]).toMatchObject({ matched: '阿里' });
  });

  it('matches a display name without its disambiguating suffix', () => {
    const dbPath = initChronicle(tmpDir);
    const id = addEntity(dbPath, '示例巳_乙组', '示例巳（乙老师组学生）');

    expect(runGroundingGate('今日同示例巳倾过', dbPath).entityIds).toEqual([id]);
  });

  it('marks every entity sharing the matched name as ambiguous', () => {
    const dbPath = initChronicle(tmpDir);
    const a = addEntity(dbPath, '示例巳A', '示例巳', ['示例巳']);
    const b = addEntity(dbPath, '示例巳B', '示例巳', ['示例巳']);

    const result = runGroundingGate('示例巳说他要参加读书会', dbPath);

    expect(result.entityIds.sort()).toEqual([a, b].sort());
    for (const e of entitiesOf(result.payload)) expect(e).toMatchObject({ matched: '示例巳', ambiguous: true });
  });

  it('requires Latin names to stand alone', () => {
    const dbPath = initChronicle(tmpDir);
    const hk = addEntity(dbPath, '香港', '香港', ['HK'], 'place');

    expect(runGroundingGate('I studied at HKExample', dbPath).entityIds).toEqual([]);
    expect(runGroundingGate('下周去hk开会', dbPath).entityIds).toEqual([hk]);
  });

  it('matches a Latin name between English words and a Chinese name split by a space', () => {
    const dbPath = initChronicle(tmpDir);
    const boston = addEntity(dbPath, '波士顿', '波士顿', ['Boston'], 'place');
    const olive = addEntity(dbPath, 'Olive Young', 'Olive Young', [], 'organization');
    const chen = addEntity(dbPath, '示例壬', '示例壬');

    expect(runGroundingGate('because guangzhou is 12 hours ahead of boston', dbPath).entityIds).toEqual([boston]);
    expect(runGroundingGate('去咗 OliveYoung 买嘢', dbPath).entityIds).toEqual([olive]);
    expect(runGroundingGate('去咗 Olive  Young 买嘢', dbPath).entityIds).toEqual([olive]);
    expect(runGroundingGate('师弟示 例壬话', dbPath).entityIds).toEqual([chen]);
  });

  it('skips merged entities', () => {
    const dbPath = initChronicle(tmpDir);
    const keep = addEntity(dbPath, '丙老师', '丙老师（示例学校）');
    const merged = addEntity(dbPath, '丙老师旧', '丙老师', ['丙老师']);
    const db = new Database(dbPath);
    db.prepare(`UPDATE entities SET merged_into = ? WHERE id = ?`).run(keep, merged);
    db.close();

    expect(runGroundingGate('丙老师又开会', dbPath).entityIds).toEqual([keep]);
  });

  it('keeps every named entity within 2KB by shrinking cards before dropping any', () => {
    const dbPath = initChronicle(tmpDir);
    const names = ['示例壬', '示例洪', '例荒', '甲老师'];
    const ids = names.map((n) => addEntity(dbPath, n, n, [n, `${n}_${'长别名'.repeat(20)}`]));
    const db = new Database(dbPath);
    for (const id of ids)
      for (let i = 0; i < 3; i++) statement(db, id, { kind: 'view', content: '很长的看法内容'.repeat(15) });
    db.close();

    const result = runGroundingGate('示例壬、示例洪、例荒同甲老师开会', dbPath);

    expect(Buffer.byteLength(result.payload, 'utf8')).toBeLessThanOrEqual(2048);
    expect(result.entityIds).toEqual(ids);
    expect(result.payload).not.toContain('cut for length');
  });

  it('removes bulky profile data before kinship, and kinship before dropping identities', () => {
    const dbPath = initChronicle(tmpDir);
    const person = addEntity(dbPath, '小陈', '小陈');
    const db = new Database(dbPath);
    statement(db, person, { attribute: 'parent_of', object_id: 1 });
    statement(db, person, { attribute: 'gender', value: '男' });
    statement(db, person, { kind: 'view', content: '长看法'.repeat(500) });
    db.close();
    const first = runGroundingGate('小陈', dbPath);
    const shrunk = entitiesOf(first.payload)[0];
    expect(first.entityIds).toEqual([person]);
    expect(Buffer.byteLength(first.payload, 'utf8')).toBeLessThanOrEqual(2048);
    expect(shrunk.kinship).toMatchObject({ term: '父亲' });
    expect(shrunk).not.toHaveProperty('attributes');
    expect(shrunk).not.toHaveProperty('recent_views');
    expect(shrunk).not.toHaveProperty('recent_occurrences');

    const writable = new Database(dbPath);
    writable
      .prepare('UPDATE entities SET aliases = ? WHERE id = ?')
      .run(JSON.stringify(['长别名'.repeat(500)]), person);
    writable.close();
    const second = runGroundingGate('小陈', dbPath);
    expect(second.entityIds).toEqual([person]);
    expect(Buffer.byteLength(second.payload, 'utf8')).toBeLessThanOrEqual(2048);
    expect(entitiesOf(second.payload)[0]).toEqual({
      id: person,
      type: 'person',
      canonical_name: '小陈',
      display_name: '小陈',
      matched: '小陈',
    });
  });

  function seedNamedGroup(dbPath: string, firstViewLength: number): number[] {
    const people = [
      { name: '示例壬', views: 1 },
      { name: '示例洪', views: 1 },
      { name: '例荒', views: 1 },
      { name: '甲老师', views: 0 },
      { name: '乙同学', views: 0 },
    ];
    const ids = people.map((p) => addEntity(dbPath, p.name, p.name, [`${p.name}哥`]));
    const db = new Database(dbPath);
    statement(db, ids[0], { attribute: 'parent_of', object_id: 1 });
    statement(db, ids[0], { attribute: 'gender', value: '男' });
    statement(db, ids[0], { kind: 'view', content: '说话很直'.repeat(firstViewLength) });
    people.forEach((p, i) => {
      if (i === 4) return;
      statement(db, ids[i], { attribute: 'occupation', value: i === 3 ? '中学老师' : '工程师' });
      for (let v = i === 0 ? 1 : 0; v < p.views; v++)
        statement(db, ids[i], { kind: 'view', content: `最近在忙项目${v}`, said_at: `2026-09-0${v + 2}` });
    });
    db.close();
    return ids;
  }

  function factsBytes(payload: string): number {
    return Buffer.byteLength(
      payload.slice(0, payload.indexOf('</grounded_facts>') + '</grounded_facts>'.length),
      'utf8',
    );
  }

  function noteOf(payload: string): string {
    return payload.slice(payload.indexOf('</grounded_facts>') + '</grounded_facts>'.length);
  }

  it('gives the entity cards the whole 2KB; the fixed note does not take from it', () => {
    const dbPath = initChronicle(tmpDir);
    const ids = seedNamedGroup(dbPath, 5);

    const result = runGroundingGate('示例壬、示例洪、例荒、甲老师和乙同学周末聚餐', dbPath);
    const cards = entitiesOf(result.payload);

    expect(result.entityIds).toEqual(ids);
    for (const card of cards) expect(card).toHaveProperty('recent_views');
    for (const card of cards) expect(card).toHaveProperty('attributes');
    expect(factsBytes(result.payload)).toBeLessThanOrEqual(2048);
    expect(factsBytes(result.payload)).toBeGreaterThan(2048 - Buffer.byteLength(noteOf(result.payload), 'utf8'));
  });

  it('shrinks only the card that is too long instead of everyone named after it', () => {
    const dbPath = initChronicle(tmpDir);
    const ids = seedNamedGroup(dbPath, 150);

    const result = runGroundingGate('示例壬、示例洪、例荒、甲老师和乙同学周末聚餐', dbPath);
    const [first, ...rest] = entitiesOf(result.payload);

    expect(result.entityIds).toEqual(ids);
    expect(factsBytes(result.payload)).toBeLessThanOrEqual(2048);
    expect(first).not.toHaveProperty('recent_views');
    expect(first.kinship).toMatchObject({ term: '父亲' });
    for (const card of rest.slice(0, 3)) expect(card).toHaveProperty('recent_views');
    expect(result.payload).not.toContain('cut for length');
  });

  it('drops the last-named entities only when even names alone exceed 2KB, and says so', () => {
    const dbPath = initChronicle(tmpDir);
    const names = Array.from({ length: 40 }, (_, i) => `测试人${String.fromCharCode(0x4e00 + i)}`);
    const ids = names.map((n) => addEntity(dbPath, n, n));

    const result = runGroundingGate(names.join('、'), dbPath);

    expect(result.entityIds.length).toBeGreaterThan(0);
    expect(result.entityIds.length).toBeLessThan(ids.length);
    expect(result.entityIds).toEqual(ids.slice(0, result.entityIds.length));
    expect(factsBytes(result.payload)).toBeLessThanOrEqual(2048);
    expect(noteOf(result.payload)).toContain('cut for length');
  });

  it('returns empty <grounded_facts/> when chronicle.db is unreadable', () => {
    const result = runGroundingGate('test message', '/nonexistent/path/chronicle.db');
    expect(result.entityIds).toEqual([]);
    expect(result.payload).toBe('<grounded_facts/>');
  });

  it('returns empty marker for empty / whitespace-only message', () => {
    const dbPath = initChronicle(tmpDir);
    expect(runGroundingGate('', dbPath).payload).toBe('<grounded_facts/>');
    expect(runGroundingGate('   \n  ', dbPath).payload).toBe('<grounded_facts/>');
  });
});
