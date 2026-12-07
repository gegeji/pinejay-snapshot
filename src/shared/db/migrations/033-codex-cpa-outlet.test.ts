import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migration033NoOp } from './033-codex-cpa-outlet.js';
import { runMigrations } from './index.js';

describe('migration 033 compatibility slot', () => {
  it('does not seed a private outlet on a fresh installation', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db);
      expect(db.prepare("SELECT id FROM api_outlets WHERE id = 'codex-cpa'").get()).toBeUndefined();
      expect(db.prepare("SELECT id FROM api_outlets WHERE id = 'codex-main'").get()).toBeDefined();
    } finally {
      db.close();
    }
  });
  it('leaves existing installation configuration unchanged', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db);
      db.prepare(
        'INSERT INTO api_outlets (id, name, upstream, auth_env_var, protocol_family, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('codex-cpa', 'Configured outlet', 'https://model.example.com', 'CUSTOM_API_KEY', 'openai', '2026-01-01');
      const before = db.prepare('SELECT * FROM api_outlets').all();
      migration033NoOp.up(db);
      expect(db.prepare('SELECT * FROM api_outlets').all()).toEqual(before);
    } finally {
      db.close();
    }
  });
});
