import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildHermesWeeklyBundle, nestHeadings } from './bundle.js';
import { splitBundle } from './run-state.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'hermes-bundle-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeChronicleDb(dbPath: string): void {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE entities (id INTEGER, type TEXT, display_name TEXT, canonical_name TEXT, first_mentioned TEXT, merged_into INTEGER);
    CREATE TABLE statements (id INTEGER, content TEXT, kind TEXT, said_at TEXT, valid_from TEXT, valid_to TEXT, holder_id INTEGER, rank TEXT, fragment_id INTEGER, occurrence_id INTEGER, retracted_at TEXT);
    INSERT INTO entities VALUES (1,'person','我','我','2026-01-01',NULL),
      (2,'occurrence','写作推进','写作推进（2020-01-01）','2026-05-08T12:00:00Z',NULL);
    INSERT INTO statements VALUES (1,'最近技术系统投入增加','view','2026-05-08','2020-01-01',NULL,1,'normal',1,2,NULL);
  `);
  db.close();
}

function writeFeedDb(dbPath: string): void {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE feed_briefings (
      briefing_date TEXT NOT NULL,
      sent_at TEXT NOT NULL,
      content_md TEXT NOT NULL,
      item_count INTEGER NOT NULL,
      exploration_count INTEGER NOT NULL,
      silent INTEGER NOT NULL
    );
  `);
  db.prepare('INSERT INTO feed_briefings VALUES (?, ?, ?, ?, ?, ?)').run(
    '2026-05-08',
    '2026-05-08T14:00:00.000Z',
    '# Daily feed\n\n- Agent systems',
    1,
    0,
    0,
  );
  db.close();
}

describe('buildHermesWeeklyBundle', () => {
  it('nests headings of embedded documents so they cannot open a bundle section', () => {
    expect(nestHeadings('# Me\n## Chronicle\n### kept\n##no-space\ntext')).toBe(
      '### Me\n### Chronicle\n### kept\n##no-space\ntext',
    );
    const split = splitBundle(
      `## User Profile\n\n${nestHeadings('## Chronicle\nlikes maps')}\n\n## Feed Context\n\nnone`,
    );
    expect(split.sections.map((section) => section.name)).toEqual(['User Profile', 'Feed Context']);
  });

  it('collects chronicle, profile and feed evidence with counts, without Talk or Hermes Feedback', () => {
    const chronicleDbPath = path.join(root, 'chronicle.db');
    const feedDbPath = path.join(root, 'feed.db');
    fs.writeFileSync(path.join(root, 'user-profile.md'), '# User\n\nInterested in agent systems.');
    writeChronicleDb(chronicleDbPath);
    writeFeedDb(feedDbPath);

    const bundle = buildHermesWeeklyBundle({
      now: new Date('2026-05-09T10:00:00.000Z'),
      chronicleDbPath,
      userProfilePath: path.join(root, 'user-profile.md'),
      feedDbPath,
      timezone: 'Asia/Shanghai',
    });

    expect(bundle.counts).toEqual({
      chronicle_statements: 1,
      chronicle_occurrences: 1,
      feed_briefings: 1,
      session_threads: 0,
      review_items: 0,
    });
    expect(bundle.markdown).toContain('## Chronicle');
    expect(bundle.markdown).toContain('写作推进');
    expect(bundle.markdown).toContain('Interested in agent systems');
    expect(bundle.markdown).toContain('Agent systems');
    expect(bundle.markdown).not.toContain('## Talk');
    expect(bundle.markdown).not.toContain('## Hermes Feedback');
    expect(bundle.markdown).not.toContain('talk_files');
    expect(bundle.markdown).not.toContain('feedback_items');
    expect(bundle.window).toEqual({ startDate: '2026-05-03', endDate: '2026-05-09' });
    expect(bundle.weekday).toBe('Saturday');
  });

  it('excludes stale Chronicle and feed evidence outside the local weekly window', () => {
    const chronicleDbPath = path.join(root, 'chronicle.db');
    const feedDbPath = path.join(root, 'feed.db');

    writeChronicleDb(chronicleDbPath);
    const chronicleDb = new Database(chronicleDbPath);
    chronicleDb.exec(`
      UPDATE entities SET display_name='Current occurrence' WHERE id=2;
      INSERT INTO entities VALUES (3,'occurrence','Stale occurrence','Stale occurrence','2026-05-01',NULL);
      INSERT INTO statements VALUES
        (2,'Stale statement','fact','2026-05-01','2026-05-08',NULL,1,'normal',2,NULL,NULL),
        (3,'Retracted statement','fact','2026-05-08',NULL,NULL,1,'normal',3,NULL,'2026-05-08');
    `);
    chronicleDb.close();

    const feedDb = new Database(feedDbPath);
    feedDb.exec(`
      CREATE TABLE feed_briefings (
        briefing_date TEXT NOT NULL,
        sent_at TEXT NOT NULL,
        content_md TEXT NOT NULL,
        item_count INTEGER NOT NULL,
        exploration_count INTEGER NOT NULL,
        silent INTEGER NOT NULL
      );
    `);
    feedDb
      .prepare('INSERT INTO feed_briefings VALUES (?, ?, ?, ?, ?, ?)')
      .run('2026-05-08', '2026-05-08T14:00:00.000Z', 'Current feed', 1, 0, 0);
    feedDb
      .prepare('INSERT INTO feed_briefings VALUES (?, ?, ?, ?, ?, ?)')
      .run('2026-05-01', '2026-05-01T14:00:00.000Z', 'Stale feed', 1, 0, 0);
    feedDb.close();

    const bundle = buildHermesWeeklyBundle({
      now: new Date('2026-05-09T10:00:00.000Z'),
      chronicleDbPath,
      userProfilePath: path.join(root, 'missing-profile.md'),
      feedDbPath,
      timezone: 'Asia/Shanghai',
    });

    expect(bundle.counts.chronicle_statements).toBe(1);
    expect(bundle.counts.feed_briefings).toBe(1);
    expect(bundle.markdown).toContain('Current occurrence');
    expect(bundle.counts.chronicle_occurrences).toBe(1);
    expect(bundle.markdown).toContain('2020-01-01');
    expect(bundle.markdown).not.toContain('Retracted statement');
    expect(bundle.markdown).toContain('Current feed');
    expect(bundle.markdown).not.toContain('Stale occurrence');
    expect(bundle.markdown).not.toContain('Stale statement');
    expect(bundle.markdown).not.toContain('Stale feed');
  });

  it('orders Chronicle ties deterministically by id descending', () => {
    const chronicleDbPath = path.join(root, 'chronicle.db');
    writeChronicleDb(chronicleDbPath);
    const chronicleDb = new Database(chronicleDbPath);
    chronicleDb.exec(`
      INSERT INTO statements VALUES
      (2,'Tie A','fact','2026-05-08',NULL,NULL,1,'normal',2,NULL,NULL),
      (3,'Tie B','fact','2026-05-08',NULL,NULL,1,'normal',3,NULL,NULL);
    `);
    chronicleDb.close();

    const bundle = buildHermesWeeklyBundle({
      now: new Date('2026-05-09T10:00:00.000Z'),
      chronicleDbPath,
      userProfilePath: path.join(root, 'missing-profile.md'),
      feedDbPath: path.join(root, 'missing-feed.db'),
      timezone: 'Asia/Shanghai',
    });

    expect(bundle.markdown.indexOf('Tie B')).toBeLessThan(bundle.markdown.indexOf('Tie A'));
  });

  it('uses the supplied timezone for the local weekly window', () => {
    const bundle = buildHermesWeeklyBundle({
      now: new Date('2026-05-09T00:30:00.000Z'),
      chronicleDbPath: path.join(root, 'missing-chronicle.db'),
      userProfilePath: path.join(root, 'missing-profile.md'),
      feedDbPath: path.join(root, 'missing-feed.db'),
      timezone: 'America/Los_Angeles',
    });

    expect(bundle.markdown).toContain('window_start_date: 2026-05-02');
    expect(bundle.markdown).toContain('window_end_date: 2026-05-08');
  });

  it('uses seven inclusive local calendar dates for the weekly window', () => {
    const bundle = buildHermesWeeklyBundle({
      now: new Date('2026-05-09T10:00:00.000Z'),
      chronicleDbPath: path.join(root, 'missing-chronicle.db'),
      userProfilePath: path.join(root, 'missing-profile.md'),
      feedDbPath: path.join(root, 'missing-feed.db'),
      timezone: 'Asia/Shanghai',
    });

    expect(bundle.markdown).toContain('window_start_date: 2026-05-03');
    expect(bundle.markdown).toContain('window_end_date: 2026-05-09');
  });

  it('uses local calendar subtraction across DST boundaries', () => {
    const bundle = buildHermesWeeklyBundle({
      now: new Date('2026-03-14T07:30:00.000Z'),
      chronicleDbPath: path.join(root, 'missing-chronicle.db'),
      userProfilePath: path.join(root, 'missing-profile.md'),
      feedDbPath: path.join(root, 'missing-feed.db'),
      timezone: 'America/Los_Angeles',
    });

    expect(bundle.markdown).toContain('window_start_date: 2026-03-08');
    expect(bundle.markdown).toContain('window_end_date: 2026-03-14');
  });

  it('uses the telling date rather than the effective date', () => {
    const chronicleDbPath = path.join(root, 'chronicle.db');
    writeChronicleDb(chronicleDbPath);
    const chronicleDb = new Database(chronicleDbPath);
    chronicleDb.exec(`
      UPDATE statements SET content='Current observed fact', valid_from='2020-01-01' WHERE id=1;
      INSERT INTO statements VALUES (2,'Old telling of current fact','fact','2026-05-01','2026-05-08',NULL,1,'normal',2,NULL,NULL);
    `);
    chronicleDb.close();

    const bundle = buildHermesWeeklyBundle({
      now: new Date('2026-05-09T10:00:00.000Z'),
      chronicleDbPath,
      userProfilePath: path.join(root, 'missing-profile.md'),
      feedDbPath: path.join(root, 'missing-feed.db'),
      timezone: 'Asia/Shanghai',
    });

    expect(bundle.markdown).toContain('Current observed fact');
    expect(bundle.markdown).toContain('said_at');
    expect(bundle.markdown).not.toContain('Old telling of current fact');
  });

  it('does not count SQL query errors as collected database rows', () => {
    const chronicleDbPath = path.join(root, 'chronicle-bad.db');
    const feedDbPath = path.join(root, 'feed-bad.db');
    const chronicleDb = new Database(chronicleDbPath);
    chronicleDb.exec(`
      CREATE TABLE events (id TEXT, title TEXT, summary TEXT, created_at TEXT);
      CREATE TABLE observations (id TEXT, content TEXT, created_at TEXT);
    `);
    chronicleDb.close();

    const feedDb = new Database(feedDbPath);
    feedDb.exec(`
      CREATE TABLE feed_briefings (
        briefing_date TEXT NOT NULL,
        sent_at TEXT NOT NULL
      );
    `);
    feedDb.close();

    const bundle = buildHermesWeeklyBundle({
      now: new Date('2026-05-09T10:00:00.000Z'),
      chronicleDbPath,
      userProfilePath: path.join(root, 'missing-profile.md'),
      feedDbPath,
      timezone: 'Asia/Shanghai',
    });

    expect(bundle.counts.chronicle_statements).toBe(0);
    expect(bundle.counts.feed_briefings).toBe(0);
    expect(bundle.markdown).toContain('Query error:');
  });

  it('records omissions instead of throwing when optional sources are absent', () => {
    const bundle = buildHermesWeeklyBundle({
      now: new Date('2026-05-09T10:00:00.000Z'),
      chronicleDbPath: path.join(root, 'missing-chronicle.db'),
      userProfilePath: path.join(root, 'missing-profile.md'),
      feedDbPath: path.join(root, 'missing-feed.db'),
      timezone: 'Asia/Shanghai',
    });

    expect(bundle.counts).toEqual({
      chronicle_statements: 0,
      chronicle_occurrences: 0,
      feed_briefings: 0,
      session_threads: 0,
      review_items: 0,
    });
    expect(bundle.markdown).toContain('missing-chronicle.db missing');
    expect(bundle.markdown).toContain('missing-profile.md missing');
    expect(bundle.markdown).not.toContain('feedback-log.md');
  });

  it('weekly bundle includes Feedback 表回顾 + 反馈自动追加 节当前内容', () => {
    const feedDbPath = path.join(root, 'feed.db');
    const feedDb = new Database(feedDbPath);
    feedDb.exec(`
      CREATE TABLE feedback (
        id                    INTEGER PRIMARY KEY AUTOINCREMENT,
        source                TEXT NOT NULL CHECK (source IN ('alpha','gamma','delta')),
        kind                  TEXT NOT NULL CHECK (kind IN ('negative','positive','elaborate','free_text','ambiguous')),
        item_ids              TEXT,
        raw_text              TEXT,
        derived_rule_id       TEXT,
        channel               TEXT NOT NULL,
        user_id               TEXT NOT NULL,
        original_message_id   TEXT,
        digest_briefing_id    INTEGER,
        ts                    TEXT NOT NULL,
        undone_at             TEXT,
        undone_reason         TEXT
      );
      CREATE INDEX idx_feedback_ts ON feedback(ts);
    `);
    const insert = feedDb.prepare(
      `INSERT INTO feedback (source, kind, raw_text, derived_rule_id, channel, user_id, ts, undone_at, undone_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(
      'alpha',
      'negative',
      '不要 LangChain marketing posts',
      'fb-aaa',
      'telegram',
      'u1',
      '2026-05-08T10:00:00.000Z',
      null,
      null,
    );
    insert.run('gamma', 'positive', null, 'fb-bbb', 'telegram', 'u1', '2026-05-08T11:00:00.000Z', null, null);
    insert.run(
      'gamma',
      'elaborate',
      '想看 RL 的细节',
      'fb-ccc',
      'telegram',
      'u1',
      '2026-05-09T09:00:00.000Z',
      null,
      null,
    );
    insert.run(
      'delta',
      'free_text',
      'cut down on retweets',
      'fb-ddd',
      'telegram',
      'u1',
      '2026-05-09T09:30:00.000Z',
      null,
      null,
    );
    insert.run(
      'alpha',
      'negative',
      '已撤销',
      'fb-eee',
      'telegram',
      'u1',
      '2026-05-09T09:45:00.000Z',
      '2026-05-09T09:50:00.000Z',
      'undo',
    );
    feedDb.close();

    const curationRulesPath = path.join(root, 'curation_rules.md');
    fs.writeFileSync(
      curationRulesPath,
      [
        '# Curation Rules',
        '',
        '## 手写规则',
        '',
        '### 全局规则',
        '- (none yet)',
        '',
        '## 反馈自动追加',
        '',
        '- 不要 LangChain marketing posts <!-- fb=aaa scope=global -->',
        '- 想看 RL 的细节 <!-- fb=ccc scope=AI -->',
        '',
        '## Hermes 综合归档',
        '',
        '- 旧的归档规则 <!-- src=feed_intel fb=zzz --> <!-- archived_by=hermes reason="stale" -->',
        '',
      ].join('\n'),
    );

    const bundle = buildHermesWeeklyBundle({
      now: new Date('2026-05-09T10:00:00.000Z'),
      chronicleDbPath: path.join(root, 'missing-chronicle.db'),
      userProfilePath: path.join(root, 'missing-profile.md'),
      feedDbPath,
      timezone: 'Asia/Shanghai',
      curationRulesPath,
    });

    expect(bundle.markdown).toContain('## Feedback 表回顾 (过去 7 天)');
    expect(bundle.markdown).toContain('## 反馈自动追加 节当前内容');

    expect(bundle.markdown).toContain('fb-aaa');
    expect(bundle.markdown).toContain('fb-bbb');
    expect(bundle.markdown).toContain('fb-ccc');
    expect(bundle.markdown).toContain('fb-ddd');
    expect(bundle.markdown).not.toContain('fb-eee');
    expect(bundle.markdown).not.toContain('已撤销');

    expect(bundle.markdown).toContain('alpha negative');
    expect(bundle.markdown).toContain('delta free_text');

    expect(bundle.markdown).not.toContain('旧的归档规则');
    expect(bundle.markdown).not.toContain('综合归档');

    expect(bundle.markdown).toContain('不要 LangChain marketing posts <!-- fb=aaa scope=global -->');
    expect(bundle.markdown).toContain('想看 RL 的细节 <!-- fb=ccc scope=AI -->');
  });

  it('resolves item-anchored γ feedback to its source name + item label (G12)', () => {
    const feedDbPath = path.join(root, 'feed.db');
    const feedDb = new Database(feedDbPath);
    feedDb.exec(`
      CREATE TABLE feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL, kind TEXT NOT NULL, item_ids TEXT, raw_text TEXT,
        derived_rule_id TEXT, channel TEXT NOT NULL, user_id TEXT NOT NULL,
        original_message_id TEXT, digest_briefing_id INTEGER, ts TEXT NOT NULL,
        undone_at TEXT, undone_reason TEXT
      );
      CREATE TABLE feed_sources (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, identifier TEXT, display_name TEXT);
      CREATE TABLE feed_items (id INTEGER PRIMARY KEY, source_id INTEGER, title TEXT, body TEXT);
      CREATE TABLE feed_scores (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER, tier INTEGER, recommendation TEXT, scored_at TEXT);
    `);
    feedDb
      .prepare(`INSERT INTO feed_sources (id, kind, identifier, display_name) VALUES (1, 'rss', 'qbitai', '量子位')`)
      .run();
    feedDb.prepare(`INSERT INTO feed_items (id, source_id, title, body) VALUES (137428, 1, '', 'tweet body')`).run();
    feedDb
      .prepare(
        `INSERT INTO feed_scores (item_id, tier, recommendation, scored_at) VALUES (137428, 1, ?, '2026-05-08T00:00:00Z')`,
      )
      .run('保留：RoboSafe 把具身智能体安全推进到运行时');
    feedDb
      .prepare(
        `INSERT INTO feedback (source, kind, item_ids, raw_text, derived_rule_id, channel, user_id, ts)
         VALUES ('gamma','negative','[137428]','👎 不要再看 source', NULL, 'telegram','u1','2026-05-08T12:00:00.000Z')`,
      )
      .run();
    feedDb.close();

    const bundle = buildHermesWeeklyBundle({
      now: new Date('2026-05-09T10:00:00.000Z'),
      chronicleDbPath: path.join(root, 'missing-chronicle.db'),
      userProfilePath: path.join(root, 'missing-profile.md'),
      feedDbPath,
      timezone: 'Asia/Shanghai',
    });

    expect(bundle.markdown).toContain('gamma negative');
    expect(bundle.markdown).toContain('source=量子位');
    expect(bundle.markdown).toContain('保留：RoboSafe');
  });

  it('lists a source that crosses 5 γ negatives in 30d, with its feedback ids', () => {
    const feedDbPath = path.join(root, 'feed.db');
    const feedDb = new Database(feedDbPath);
    feedDb.exec(`
      CREATE TABLE feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL, kind TEXT NOT NULL, item_ids TEXT, raw_text TEXT,
        derived_rule_id TEXT, channel TEXT NOT NULL, user_id TEXT NOT NULL,
        original_message_id TEXT, digest_briefing_id INTEGER, ts TEXT NOT NULL,
        undone_at TEXT, undone_reason TEXT
      );
      CREATE TABLE feed_sources (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, identifier TEXT, display_name TEXT);
      CREATE TABLE feed_items (id INTEGER PRIMARY KEY, source_id INTEGER, title TEXT, body TEXT);
    `);
    feedDb.prepare(`INSERT INTO feed_sources (id, display_name) VALUES (1, '吵闹源'), (2, '安静源')`).run();
    const insItem = feedDb.prepare(`INSERT INTO feed_items (id, source_id) VALUES (?, ?)`);
    for (let i = 1; i <= 6; i++) insItem.run(100 + i, 1);
    for (let i = 1; i <= 2; i++) insItem.run(200 + i, 2);
    const insFb = feedDb.prepare(
      `INSERT INTO feedback (source, kind, item_ids, channel, user_id, ts) VALUES ('gamma','negative',?, 'telegram','u1',?)`,
    );
    for (let i = 1; i <= 5; i++) insFb.run(`[${100 + i}]`, `2026-05-0${i}T10:00:00.000Z`);
    for (let i = 1; i <= 2; i++) insFb.run(`[${200 + i}]`, `2026-05-0${i}T11:00:00.000Z`);
    feedDb.close();

    const bundle = buildHermesWeeklyBundle({
      now: new Date('2026-05-09T10:00:00.000Z'),
      chronicleDbPath: path.join(root, 'missing-chronicle.db'),
      userProfilePath: path.join(root, 'missing-profile.md'),
      feedDbPath,
      timezone: 'Asia/Shanghai',
    });

    expect(bundle.markdown).toContain('## γ 负反馈来源聚合');
    expect(bundle.markdown).toMatch(/source=吵闹源: 5 条 γ 负反馈 \(feedback ids: 5,4,3,2,1\)/);
    expect(bundle.markdown).not.toContain('propose_consolidated_rule');
    expect(bundle.gammaSources).toBe(1);
    expect(bundle.markdown).not.toContain('安静源');
  });

  it('weekly bundle handles empty feedback + missing curation_rules.md gracefully', () => {
    const feedDbPath = path.join(root, 'feed.db');
    const feedDb = new Database(feedDbPath);
    feedDb.exec(`
      CREATE TABLE feedback (
        id                    INTEGER PRIMARY KEY AUTOINCREMENT,
        source                TEXT NOT NULL,
        kind                  TEXT NOT NULL,
        item_ids              TEXT,
        raw_text              TEXT,
        derived_rule_id       TEXT,
        channel               TEXT NOT NULL,
        user_id               TEXT NOT NULL,
        original_message_id   TEXT,
        digest_briefing_id    INTEGER,
        ts                    TEXT NOT NULL,
        undone_at             TEXT,
        undone_reason         TEXT
      );
    `);
    feedDb.close();

    const bundle = buildHermesWeeklyBundle({
      now: new Date('2026-05-09T10:00:00.000Z'),
      chronicleDbPath: path.join(root, 'missing-chronicle.db'),
      userProfilePath: path.join(root, 'missing-profile.md'),
      feedDbPath,
      timezone: 'Asia/Shanghai',
      curationRulesPath: path.join(root, 'missing-curation.md'),
    });

    expect(bundle.markdown).toContain('## Feedback 表回顾 (过去 7 天)');
    expect(bundle.markdown).toContain('(no feedback in the last 7 days)');
    expect(bundle.markdown).toContain('## 反馈自动追加 节当前内容');
    expect(bundle.markdown).toContain('Omission: missing-curation.md missing');
  });
});
