import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { applyMigrations } from './index.js';

describe('migration 007-feedback-table', () => {
  it('creates feedback table with the expected columns and indexes', () => {
    const db = new Database(':memory:');
    applyMigrations(db);

    const cols = db.prepare(`PRAGMA table_info(feedback)`).all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toEqual([
      'id',
      'source',
      'kind',
      'item_ids',
      'raw_text',
      'derived_rule_id',
      'channel',
      'user_id',
      'original_message_id',
      'digest_briefing_id',
      'ts',
      'undone_at',
      'undone_reason',
    ]);

    const indexes = db.prepare(`PRAGMA index_list(feedback)`).all() as Array<{ name: string }>;
    const named = indexes
      .map((i) => i.name)
      .filter((n) => n.startsWith('idx_feedback_'))
      .sort();
    expect(named).toEqual([
      'idx_feedback_rule',
      'idx_feedback_source_kind',
      'idx_feedback_ts',
      'idx_feedback_unique_active',
    ]);
  });

  it('enforces source CHECK constraint', () => {
    const db = new Database(':memory:');
    applyMigrations(db);
    expect(() =>
      db
        .prepare(
          `INSERT INTO feedback (source, kind, channel, user_id, ts) VALUES ('bogus','negative','t','u','2026-05-14T00:00:00Z')`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);
  });

  it('enforces kind CHECK constraint', () => {
    const db = new Database(':memory:');
    applyMigrations(db);
    expect(() =>
      db
        .prepare(
          `INSERT INTO feedback (source, kind, channel, user_id, ts) VALUES ('alpha','wat','t','u','2026-05-14T00:00:00Z')`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);
  });

  it('accepts every documented source/kind combination', () => {
    const db = new Database(':memory:');
    applyMigrations(db);
    const sources = ['alpha', 'gamma', 'delta'];
    const kinds = ['negative', 'positive', 'elaborate', 'free_text', 'ambiguous'];
    const insert = db.prepare(
      `INSERT INTO feedback (source, kind, channel, user_id, ts) VALUES (?, ?, 'telegram', 'u1', '2026-05-14T00:00:00Z')`,
    );
    for (const source of sources) {
      for (const kind of kinds) {
        expect(() => insert.run(source, kind)).not.toThrow();
      }
    }
    const count = db.prepare(`SELECT COUNT(*) AS n FROM feedback`).get() as { n: number };
    expect(count.n).toBe(sources.length * kinds.length);
  });

  it('records the migration in schema_version', () => {
    const db = new Database(':memory:');
    applyMigrations(db);
    const row = db.prepare(`SELECT name FROM schema_version WHERE version = 7`).get() as { name: string } | undefined;
    expect(row?.name).toBe('feedback-table');
  });
});
