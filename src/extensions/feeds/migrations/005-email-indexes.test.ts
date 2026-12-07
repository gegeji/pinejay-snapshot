import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyMigrations } from './index.js';
import { migration001CreateFeedSchema } from './001-initial.js';
import { migration002AddDeliveryOperationIds } from './002-operation-ids.js';
import { migration003AllowXHomeSourceKind } from './003-x-home-source-kind.js';
import { migration004CreateEmailItems } from './004-email-items.js';

let tmpDir: string;
let db: Database.Database;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-feed-migration-005-'));
  db = new Database(path.join(tmpDir, 'feed.db'));
});

afterEach(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('feed migration 005', () => {
  it('upgrades v4 email DBs to the expression index used by pending selection', () => {
    db.exec(`
      CREATE TABLE schema_version (
        version    INTEGER PRIMARY KEY,
        name       TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);

    for (const migration of [
      migration001CreateFeedSchema,
      migration002AddDeliveryOperationIds,
      migration003AllowXHomeSourceKind,
      migration004CreateEmailItems,
    ]) {
      migration.up(db);
      db.prepare('INSERT INTO schema_version VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        '2026-05-09T00:00:00.000Z',
      );
    }
    db.exec(`
      DROP INDEX idx_email_items_unsummarized;
      CREATE INDEX idx_email_items_unsummarized ON email_items(summarized_at, received_at);
      INSERT INTO email_items(account,account_label,message_id,from_email,subject,body,received_at,fetched_at)
        VALUES('inbox','Inbox','old-email','reader@example.test','Original subject','Original body','2026-05-09T00:00:00Z','2026-05-09T00:00:00Z');
      INSERT INTO feed_briefings(briefing_date,sent_at,content_md,item_count,exploration_count)
        VALUES('2026-05-09','2026-05-09T00:00:00Z','Historical briefing',1,0);
    `);

    applyMigrations(db);
    expect(db.prepare('SELECT MAX(version) AS version FROM schema_version').get()).toEqual({ version: 23 });
    expect(db.prepare('SELECT subject,body FROM email_items').get()).toEqual({
      subject: 'Original subject',
      body: 'Original body',
    });
    expect(db.prepare('SELECT content_md,document_json FROM feed_briefings').get()).toEqual({
      content_md: 'Historical briefing',
      document_json: null,
    });
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(() => applyMigrations(db)).not.toThrow();

    const indexSql = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_email_items_pending'")
      .get() as { sql: string };
    expect(indexSql.sql).toContain('datetime(received_at)');

    const plan = db
      .prepare(
        `
          EXPLAIN QUERY PLAN
          SELECT *
          FROM email_items
          WHERE disposition IS NULL
          ORDER BY datetime(received_at) ASC, id ASC
          LIMIT 10
        `,
      )
      .all() as Array<{ detail: string }>;
    expect(plan.map((row) => row.detail).join('\n')).not.toContain('USE TEMP B-TREE FOR ORDER BY');
  });
});
