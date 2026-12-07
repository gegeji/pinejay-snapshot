import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import Database from 'better-sqlite3';
import { undoMostRecentAutoRule } from './undo.js';

describe('undoMostRecentAutoRule', () => {
  it('removes the last line in ## 反馈自动追加 and soft-deletes feedback row', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'undo-'));
    const cr = path.join(tmp, 'curation_rules.md');
    fs.writeFileSync(
      cr,
      `## 手写规则\n- M1\n\n## 反馈自动追加\n- 丢弃: X <!-- fb=abc -->\n- 丢弃: Y <!-- fb=def -->\n\n## Hermes 综合归档\n`,
    );
    const db = new Database(':memory:');
    db.exec(
      `CREATE TABLE feedback (id INTEGER PRIMARY KEY, source TEXT, kind TEXT, derived_rule_id TEXT, ts TEXT, undone_at TEXT, undone_reason TEXT);`,
    );
    db.prepare(
      `INSERT INTO feedback (id, source, kind, derived_rule_id, ts) VALUES (1, 'alpha', 'negative', 'fb-abc', '2026-05-14T09:00Z'), (2, 'alpha', 'negative', 'fb-def', '2026-05-14T10:00Z')`,
    ).run();

    const res = await undoMostRecentAutoRule({
      db,
      curationRulesPath: cr,
      channel: 'telegram',
      user_id: 'telegram:u',
      now: () => '2026-05-14T11:00:00Z',
    });

    expect(res).toEqual({ undone_rule_ids: ['fb-def'], message: expect.stringContaining('已撤销') });
    expect(fs.readFileSync(cr, 'utf-8')).not.toContain('fb=def');
    expect(fs.readFileSync(cr, 'utf-8')).toContain('fb=abc');
    const row = db.prepare(`SELECT undone_at, undone_reason FROM feedback WHERE derived_rule_id = 'fb-def'`).get() as {
      undone_at: string;
      undone_reason: string;
    };
    expect(row.undone_at).toBe('2026-05-14T11:00:00Z');
    expect(row.undone_reason).toBe('user_undo');

    const finalTxt = fs.readFileSync(cr, 'utf-8');
    expect(finalTxt).toContain('## 手写规则\n- M1');
    expect(finalTxt).toContain('## Hermes 综合归档');
  });

  it('deletes inside 反馈自动追加 even when 手写规则 holds a byte-identical copy', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'undo-'));
    const cr = path.join(tmp, 'curation_rules.md');
    const dupLine = '- 丢弃: X <!-- fb=abc -->';
    fs.writeFileSync(
      cr,
      `## 手写规则\n### 全局规则\n${dupLine}\n\n## 反馈自动追加\n${dupLine}\n\n## Hermes 综合归档\n`,
    );
    const db = new Database(':memory:');
    db.exec(
      `CREATE TABLE feedback (id INTEGER PRIMARY KEY, source TEXT, kind TEXT, derived_rule_id TEXT, ts TEXT, undone_at TEXT, undone_reason TEXT);`,
    );
    db.prepare(
      `INSERT INTO feedback (id, source, kind, derived_rule_id, ts) VALUES (1, 'alpha', 'negative', 'fb-abc', '2026-05-14T09:00Z')`,
    ).run();

    const res = await undoMostRecentAutoRule({
      db,
      curationRulesPath: cr,
      channel: 'telegram',
      user_id: 'telegram:u',
      now: () => '2026-05-14T11:00:00Z',
    });

    expect(res.undone_rule_ids).toEqual(['fb-abc']);
    const after = fs.readFileSync(cr, 'utf-8');
    const manual = after.slice(after.indexOf('## 手写规则'), after.indexOf('## 反馈自动追加'));
    const auto = after.slice(after.indexOf('## 反馈自动追加'), after.indexOf('## Hermes 综合归档'));
    expect(manual).toContain(dupLine);
    expect(auto).not.toContain('fb=abc');
  });

  it('treats a bare --- separator as no rule rather than a malformed one', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'undo-'));
    const cr = path.join(tmp, 'curation_rules.md');
    fs.writeFileSync(cr, `## 手写规则\n- M1\n\n## 反馈自动追加\n\n---\n\n## Hermes 综合归档\n`);
    const db = new Database(':memory:');
    db.exec(
      `CREATE TABLE feedback (id INTEGER PRIMARY KEY, source TEXT, kind TEXT, derived_rule_id TEXT, ts TEXT, undone_at TEXT, undone_reason TEXT);`,
    );

    const res = await undoMostRecentAutoRule({ db, curationRulesPath: cr, channel: 'telegram', user_id: 'u' });
    expect(res.message).toBe('没有近期可撤销的规则');
  });

  it('returns "nothing to undo" if 反馈自动追加 is empty', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'undo-'));
    const cr = path.join(tmp, 'curation_rules.md');
    fs.writeFileSync(cr, `## 手写规则\n- M1\n\n## 反馈自动追加\n\n## Hermes 综合归档\n`);
    const db = new Database(':memory:');
    db.exec(
      `CREATE TABLE feedback (id INTEGER PRIMARY KEY, source TEXT, kind TEXT, derived_rule_id TEXT, ts TEXT, undone_at TEXT, undone_reason TEXT);`,
    );

    const res = await undoMostRecentAutoRule({
      db,
      curationRulesPath: cr,
      channel: 'telegram',
      user_id: 'telegram:u',
      now: () => '2026-05-14T11:00:00Z',
    });

    expect(res.undone_rule_ids).toEqual([]);
    expect(res.message).toContain('没有近期可撤销');
    expect(fs.readFileSync(cr, 'utf-8')).toBe(`## 手写规则\n- M1\n\n## 反馈自动追加\n\n## Hermes 综合归档\n`);
  });

  it('returns appropriate message if last auto rule moved to 手写规则 (i.e. promoted out and 反馈自动追加 is now empty or last line lacks fb= marker)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'undo-'));
    const cr = path.join(tmp, 'curation_rules.md');
    const original = `## 手写规则\n- 已晋升: 丢弃 X (来自反馈)\n\n## 反馈自动追加\n- 旧格式: 一些笔记\n\n## Hermes 综合归档\n`;
    fs.writeFileSync(cr, original);
    const db = new Database(':memory:');
    db.exec(
      `CREATE TABLE feedback (id INTEGER PRIMARY KEY, source TEXT, kind TEXT, derived_rule_id TEXT, ts TEXT, undone_at TEXT, undone_reason TEXT);`,
    );

    const res = await undoMostRecentAutoRule({
      db,
      curationRulesPath: cr,
      channel: 'telegram',
      user_id: 'telegram:u',
      now: () => '2026-05-14T11:00:00Z',
    });

    expect(res.undone_rule_ids).toEqual([]);
    expect(res.message).toMatch(/手动|fb=|格式异常/);
    expect(fs.readFileSync(cr, 'utf-8')).toBe(original);
  });
});
