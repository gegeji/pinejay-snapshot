import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb, runMigrations } from '../index.js';
import { migration055RecreateVoiceEchoColumnDefaultOn } from './055-voice-echo-default-on.js';

beforeEach(() => {
  initTestDb();
  runMigrations(getDb());
});

afterEach(() => {
  closeDb();
});

describe('migration 055: voice-echo-default-on', () => {
  it('flips agent_groups.voice_echo_transcript default 0 → 1 (echo default ON)', () => {
    const cols = getDb().prepare('PRAGMA table_info(agent_groups)').all() as {
      name: string;
      notnull: number;
      dflt_value: string | null;
    }[];

    const col = cols.find((c) => c.name === 'voice_echo_transcript');
    expect(col, 'voice_echo_transcript should exist').toBeDefined();
    expect(col!.notnull).toBe(1);
    expect(String(col!.dflt_value)).toBe('1');
  });

  it('inserting a minimal agent_groups row defaults the echo to on (1)', () => {
    const db = getDb();
    db.prepare(
      `INSERT INTO agent_groups (id, name, folder, created_at)
       VALUES (?, ?, ?, ?)`,
    ).run('test-group', 'test-group', 'test-group', new Date().toISOString());

    const row = db.prepare('SELECT * FROM agent_groups WHERE id = ?').get('test-group') as Record<string, unknown>;
    expect(row.voice_echo_transcript).toBe(1);
  });

  it('does not clobber a deliberate per-group opt-out (0) on a later migration pass', () => {
    const db = getDb();
    db.prepare(
      `INSERT INTO agent_groups (id, name, folder, created_at)
       VALUES (?, ?, ?, ?)`,
    ).run('opted-out', 'opted-out', 'opted-out', new Date().toISOString());
    db.prepare('UPDATE agent_groups SET voice_echo_transcript = 0 WHERE id = ?').run('opted-out');

    runMigrations(db);

    const row = db.prepare('SELECT voice_echo_transcript AS v FROM agent_groups WHERE id = ?').get('opted-out') as {
      v: number;
    };
    expect(row.v).toBe(0);
  });

  it('is idempotent — running the migration body twice does not throw, re-drop, or clobber an opted-out row', () => {
    const db = getDb();
    db.prepare(
      `INSERT INTO agent_groups (id, name, folder, created_at)
       VALUES (?, ?, ?, ?)`,
    ).run('opted-out-2', 'opted-out-2', 'opted-out-2', new Date().toISOString());
    db.prepare('UPDATE agent_groups SET voice_echo_transcript = 0 WHERE id = ?').run('opted-out-2');

    migration055RecreateVoiceEchoColumnDefaultOn.up(db);
    migration055RecreateVoiceEchoColumnDefaultOn.up(db);

    const col = (
      db.prepare('PRAGMA table_info(agent_groups)').all() as { name: string; dflt_value: string | null }[]
    ).find((c) => c.name === 'voice_echo_transcript');
    expect(String(col!.dflt_value)).toBe('1');

    const row = db.prepare('SELECT voice_echo_transcript AS v FROM agent_groups WHERE id = ?').get('opted-out-2') as {
      v: number;
    };
    expect(row.v).toBe(0);
  });
});
