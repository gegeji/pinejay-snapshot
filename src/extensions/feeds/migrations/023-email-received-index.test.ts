import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { selectEmailsToJudge } from '../../email/gate-store.js';
import { applyMigrations } from './index.js';

let tmpDir: string;
let db: Database.Database;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-feed-migration-023-'));
  db = new Database(path.join(tmpDir, 'feed.db'));
  applyMigrations(db);
});

afterEach(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function insertEmail(id: number, receivedAt: string): void {
  db.prepare(
    `INSERT INTO email_items (id, account, account_label, message_id, from_email, subject, body, received_at, fetched_at)
     VALUES (?, 'a', 'A', ?, 'x@example.com', 's', 'b', ?, ?)`,
  ).run(id, `m-${id}`, receivedAt, receivedAt);
}

describe('feed migration 023', () => {
  it('lets the gate backfill read recent mail through the received index', () => {
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT e.id FROM email_items e
         LEFT JOIN email_gate_results g ON g.email_id = e.id
         WHERE datetime(e.received_at) >= datetime(@since) AND e.id > @minId
           AND (g.email_id IS NULL OR (g.verdict = 'failed' AND g.attempts < @maxAttempts))
         ORDER BY datetime(e.received_at) DESC, e.id DESC
         LIMIT @limit`,
      )
      .all({ since: '2026-11-01T00:00:00.000Z', minId: 0, maxAttempts: 3, limit: 20 }) as Array<{ detail: string }>;
    const detail = plan.map((row) => row.detail).join('\n');
    expect(detail).toContain('idx_email_items_received');
    expect(detail).not.toContain('USE TEMP B-TREE FOR ORDER BY');
  });

  it('keeps the backfill selection newest first and bounded by the window', () => {
    insertEmail(1, '2026-10-01T00:00:00.000Z');
    insertEmail(2, '2026-11-20T08:00:00.000Z');
    insertEmail(3, '2026-11-21T08:00:00.000Z');
    insertEmail(4, '2026-11-21T08:00:00.000Z');
    expect(selectEmailsToJudge(db, { sinceIso: '2026-11-01T00:00:00.000Z', maxAttempts: 3, limit: 20 })).toEqual([
      4, 3, 2,
    ]);
  });
});
