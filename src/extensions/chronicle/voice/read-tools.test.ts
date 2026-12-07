import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { applyInitSchema, applyMigrations } from '../db/schema.js';
import {
  buildVoiceOpeningContext,
  executeVoiceReadTool,
  fitWithinByteCap,
  VOICE_TOOL_MAX_BYTES,
} from './read-tools.js';

function createChronicleFixtureDb(): Database.Database {
  const db = new Database(':memory:');
  applyInitSchema(db);
  applyMigrations(db);
  db.pragma('foreign_keys = OFF');

  db.prepare(
    `INSERT OR REPLACE INTO entities (id, type, canonical_name, display_name, aliases)
     VALUES (1, 'person', '我', '我', '[]'),
            (2, 'person', '示例小禾', '示例小禾（木工课同学）', '["小禾"]'),
            (3, 'org', '松果手作社', '松果手作社', '["松果"]'),
            (4, 'occurrence', '甲岭街道手作市集', '甲岭街道手作市集', '[]')`,
  ).run();

  const longProse = '这是一篇很长的原始日记正文，绝不能在语音查库时整篇吐出。'.repeat(200);
  db.prepare(
    `INSERT INTO fragments (id, conversation_date, created_at, raw_text)
     VALUES (10, '2026-10-18', '2026-10-18T20:00:00Z', ?)`,
  ).run(longProse);

  db.prepare(
    `INSERT INTO statements (id, fragment_id, kind, subject_id, attribute, value, object_id, content, excerpt, span_start, span_end, said_at, occurrence_id, created_at, created_by)
     VALUES (100, 10, 'fact', 2, 'residence', '甲岭区', NULL, '示例小禾目前住在甲岭区', '示例小禾目前住在甲岭区', 0, 11, '2026-10-18', NULL, '2026-10-18T20:01:00Z', 'test'),
            (101, 10, 'happened', 2, NULL, NULL, NULL, '跟示例小禾去甲岭街道逛手作市集', '跟示例小禾去甲岭街道逛手作市集', 12, 27, '2026-10-18', 4, '2026-10-18T20:02:00Z', 'test'),
            (102, 10, 'view', 2, NULL, NULL, NULL, '示例小禾觉得自己带班更自在', '示例小禾觉得自己带班更自在', 28, 41, '2026-10-18', NULL, '2026-10-18T20:03:00Z', 'test')`,
  ).run();

  db.prepare(
    `INSERT INTO pending_topics (topic, context, status, created_at)
     VALUES ('问示例小禾木工班报名进展', '上次木工课提到', 'pending', '2026-10-18T20:05:00Z'),
            ('已完成的话题', NULL, 'resolved', '2026-10-17T20:05:00Z')`,
  ).run();

  return db;
}

describe('chronicle voice read tools', () => {
  it('rejects arbitrary SQL, view-fragment, and audit/check operations', () => {
    const db = createChronicleFixtureDb();
    for (const disallowed of ['sql', 'view-fragment', 'audit_log', 'check_runs', 'clarification_requests']) {
      const result = executeVoiceReadTool(disallowed, { query: 'SELECT * FROM entities' }, db);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe('UNKNOWN_TOOL');
    }
    db.close();
  });

  it('lookup_entity finds entities by name or alias and returns compact cards', () => {
    const db = createChronicleFixtureDb();
    const res = executeVoiceReadTool('lookup_entity', { query: '小禾' }, db);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.displaySummary).toContain('查找了实体');
      expect(res.entityCards).toHaveLength(1);
      expect(res.entityCards[0].canonicalName).toBe('示例小禾');
      expect(Buffer.byteLength(JSON.stringify(res.result), 'utf8')).toBeLessThanOrEqual(VOICE_TOOL_MAX_BYTES);
    }
    db.close();
  });

  it('get_entity_brief returns bounded entity attributes, views, and occurrences', () => {
    const db = createChronicleFixtureDb();
    const res = executeVoiceReadTool('get_entity_brief', { name: '示例小禾' }, db);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.displaySummary).toBe('查了档案：示例小禾');
      expect(res.result.canonical_name).toBe('示例小禾');
      expect((res.result.recent_views as unknown[]).length).toBe(1);
      expect(Buffer.byteLength(JSON.stringify(res.result), 'utf8')).toBeLessThanOrEqual(VOICE_TOOL_MAX_BYTES);
    }
    db.close();
  });

  it('search_chronicle returns dated statement briefs within 2 KB', () => {
    const db = createChronicleFixtureDb();
    const res = executeVoiceReadTool('search_chronicle', { query: '市集' }, db);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.displaySummary).toBe('搜索了往事：市集');
      const items = res.result.items as Array<{ date: string; content: string }>;
      expect(items).toHaveLength(1);
      expect(items[0].date).toBe('2026-10-18');
      expect(Buffer.byteLength(JSON.stringify(res.result), 'utf8')).toBeLessThanOrEqual(VOICE_TOOL_MAX_BYTES);
    }
    db.close();
  });

  it('get_day_brief returns structured highlights and never leaks raw fragment prose', () => {
    const db = createChronicleFixtureDb();
    const res = executeVoiceReadTool('get_day_brief', { date: '2026-10-18' }, db);
    expect(res.ok).toBe(true);
    if (res.ok) {
      const serialized = JSON.stringify(res.result);
      expect(serialized).not.toContain('绝不能在语音查库时整篇吐出');
      expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(VOICE_TOOL_MAX_BYTES);
      expect((res.result.items as unknown[]).length).toBeGreaterThan(0);
    }
    db.close();
  });

  it('fitWithinByteCap enforces the 2048-byte UTF-8 ceiling on oversized payloads', () => {
    const huge = {
      items: Array.from({ length: 40 }, (_, i) => ({
        date: '2026-10-18',
        content: `第 ${i} 条非常长的陈述内容，用来测试字节上限裁剪逻辑是否生效。`.repeat(3),
      })),
    };
    const fitted = fitWithinByteCap(huge, VOICE_TOOL_MAX_BYTES);
    expect(Buffer.byteLength(JSON.stringify(fitted), 'utf8')).toBeLessThanOrEqual(VOICE_TOOL_MAX_BYTES);
    expect(fitted.truncated).toBe(true);
  });

  it('buildVoiceOpeningContext includes pending topics and frequent people without resolved topics', () => {
    const db = createChronicleFixtureDb();
    const ctx = buildVoiceOpeningContext(db, new Date('2026-10-19T08:00:00Z'));
    expect(ctx.pendingTopics).toHaveLength(1);
    expect(ctx.pendingTopics[0].topic).toBe('问示例小禾木工班报名进展');
    expect(ctx.frequentPeople.some((p) => p.name === '示例小禾')).toBe(true);
    expect(ctx.recentDays.some((d) => d.date === '2026-10-18')).toBe(true);
    expect(ctx.promptText).toContain('日记草稿');
    expect(ctx.promptText).toContain('先查史库');
    expect(ctx.promptText).toContain('问示例小禾木工班报名进展');
    expect(ctx.promptText).toContain('示例小禾');
    db.close();
  });
});
