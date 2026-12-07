import fs from 'fs';
import os from 'os';
import path from 'path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { migration123CorrectHistoricalClaudeUsage } from './123-usage-history-correction.js';
import { runMigrations } from './index.js';

let dir: string;
let db: Database.Database;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-123-'));
  db = new Database(path.join(dir, 'v2.db'));
  runMigrations(db);
});
afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function insertLegacyClaudeRow() {
  db.prepare(
    `INSERT INTO usage_turns (usage_uuid, created_at, agent_group_id, session_id, provider, model_id,
       tokens_in, tokens_out, cost_usd, cost_estimated)
     VALUES ('legacy-1', '2026-10-10T01:00:09.000Z', 'demo_group', 'sess-1', 'claude', 'claude-opus-4-8', 100, 5, 0.1, 0)`,
  ).run();
}

describe('migration 123', () => {
  it('fails instead of recording itself applied when Claude rows exist but the session records are missing', () => {
    insertLegacyClaudeRow();
    expect(() => migration123CorrectHistoricalClaudeUsage.up(db)).toThrow(
      /1 historical Claude rows need the session records/,
    );
  });

  it('runs with the sessions directory beside the database and keeps rows without evidence', () => {
    insertLegacyClaudeRow();
    fs.mkdirSync(path.join(dir, 'v2-sessions'));
    expect(() => migration123CorrectHistoricalClaudeUsage.up(db)).not.toThrow();
    const row = db.prepare("SELECT cost_usd FROM usage_turns WHERE usage_uuid = 'legacy-1'").get() as {
      cost_usd: number;
    };
    expect(row.cost_usd).toBe(0.1);
  });
});
