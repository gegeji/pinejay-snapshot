import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { cleanupSessionInboundDb } from './cleanup-stuck-deliveries.js';

let tmpDir: string;
let dbPath: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-cleanup-stuck-'));
  dbPath = path.join(tmpDir, 'inbound.db');
  const db = new Database(dbPath);
  db.pragma('journal_mode = DELETE');
  db.exec(`
    CREATE TABLE delivered (
      message_out_id TEXT PRIMARY KEY,
      platform_message_id TEXT,
      status TEXT NOT NULL,
      delivered_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      last_attempt_at TEXT,
      last_error TEXT
    );
  `);
  db.close();
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function seedRow(
  msgId: string,
  status: 'retrying' | 'cancelled' | 'delivered',
  attempts: number,
  lastError: string | null = null,
): void {
  const db = new Database(dbPath);
  db.prepare(
    `INSERT INTO delivered (message_out_id, status, attempts, next_attempt_at, last_error)
     VALUES (?, ?, ?, '2999-01-01T00:00:00.000Z', ?)`,
  ).run(msgId, status, attempts, lastError);
  db.close();
}

function getStatus(msgId: string): { status: string; last_error: string | null; next_attempt_at: string | null } {
  const db = new Database(dbPath);
  const row = db
    .prepare('SELECT status, last_error, next_attempt_at FROM delivered WHERE message_out_id = ?')
    .get(msgId) as { status: string; last_error: string | null; next_attempt_at: string | null };
  db.close();
  return row;
}

describe('cleanup-stuck-deliveries — cleanupSessionInboundDb', () => {
  it('flips retrying rows with attempts > MAX to cancelled and prefixes last_error', () => {
    seedRow('msg-zombie-1', 'retrying', 200, 'Network error from long ago');
    seedRow('msg-zombie-2', 'retrying', 168, 'Same conflict on every retry');
    seedRow('msg-young', 'retrying', 3, 'recent flake');
    seedRow('msg-delivered', 'delivered', 0, null);

    const report = cleanupSessionInboundDb('sess-test', dbPath, 50);
    expect(report).not.toBeNull();
    expect(report!.cancelledCount).toBe(2);
    expect(report!.sessionId).toBe('sess-test');

    expect(getStatus('msg-zombie-1').status).toBe('cancelled');
    expect(getStatus('msg-zombie-1').last_error).toBe('zombie-cleanup: Network error from long ago');
    expect(getStatus('msg-zombie-1').next_attempt_at).toBeNull();

    expect(getStatus('msg-zombie-2').status).toBe('cancelled');
    expect(getStatus('msg-young').status).toBe('retrying');
    expect(getStatus('msg-delivered').status).toBe('delivered');
  });

  it('is idempotent — second run touches nothing', () => {
    seedRow('msg-zombie-1', 'retrying', 200, 'old');
    seedRow('msg-zombie-2', 'retrying', 100, 'old2');

    const first = cleanupSessionInboundDb('sess-test', dbPath, 50);
    expect(first!.cancelledCount).toBe(2);

    const second = cleanupSessionInboundDb('sess-test', dbPath, 50);
    expect(second!.cancelledCount).toBe(0);

    expect(getStatus('msg-zombie-1').last_error).toBe('zombie-cleanup: old');
    expect(getStatus('msg-zombie-2').last_error).toBe('zombie-cleanup: old2');
  });

  it('returns null when inbound.db file is missing', () => {
    const missing = path.join(tmpDir, 'does-not-exist.db');
    expect(cleanupSessionInboundDb('sess-x', missing, 50)).toBeNull();
  });

  it('ignores cancelled rows with attempts > MAX (only retrying is touched)', () => {
    seedRow('msg-already-cancelled', 'cancelled', 200, 'preexisting');

    const report = cleanupSessionInboundDb('sess-test', dbPath, 50);
    expect(report!.cancelledCount).toBe(0);
    expect(getStatus('msg-already-cancelled').last_error).toBe('preexisting');
  });
});
