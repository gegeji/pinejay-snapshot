import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { closeSessionDb, getOutboundDb } from './connection.js';

let previousOutbound: string | undefined;
let testDir: string | undefined;

beforeEach(() => {
  previousOutbound = process.env.NANOCLAW_OUTBOUND_DB;
  closeSessionDb();
});

afterEach(() => {
  closeSessionDb();
  if (previousOutbound === undefined) delete process.env.NANOCLAW_OUTBOUND_DB;
  else process.env.NANOCLAW_OUTBOUND_DB = previousOutbound;
  if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  testDir = undefined;
});

async function holdWriteLock(file: string, holdMs: number): Promise<() => Promise<number>> {
  const script = `
    const { Database } = require('bun:sqlite');
    const db = new Database(${JSON.stringify(file)});
    db.exec('BEGIN EXCLUSIVE');
    db.exec("INSERT INTO probe (v) VALUES ('held')");
    console.log('locked');
    await Bun.stdin.text();
    Bun.sleepSync(${holdMs});
    db.exec('COMMIT');
    db.close();
  `;
  const child = Bun.spawn([process.execPath, '-e', script], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
  const reader = child.stdout.getReader();
  let seen = '';
  while (!seen.includes('locked')) {
    const { value, done } = await reader.read();
    if (done) throw new Error('lock holder exited before taking the lock');
    seen += new TextDecoder().decode(value);
  }
  return () => {
    child.stdin.end();
    return child.exited;
  };
}

describe('outbound.db open under a concurrent writer', () => {
  it('waits for the other writer instead of failing, and keeps the busy timeout on the cached handle', async () => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-outbound-open-'));
    const file = path.join(testDir, 'outbound.db');
    const seed = new Database(file);
    seed.exec('PRAGMA journal_mode = DELETE');
    seed.exec('CREATE TABLE probe (v TEXT)');
    seed.close();
    process.env.NANOCLAW_OUTBOUND_DB = file;

    const releaseAfterDelay = await holdWriteLock(file, 400);
    const startedAt = performance.now();
    const released = releaseAfterDelay();
    try {
      const db = getOutboundDb();
      expect(performance.now() - startedAt).toBeGreaterThan(100);

      expect(db.query('PRAGMA database_list').all()).toContainEqual(expect.objectContaining({ name: 'main', file }));
      expect(getOutboundDb()).toBe(db);
      expect(db.query('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
      expect(db.query("SELECT name FROM sqlite_master WHERE name = 'effects'").get()).toEqual({ name: 'effects' });
    } finally {
      expect(await released).toBe(0);
    }
  });
});
