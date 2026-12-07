import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration084CreateTelegramPairings } from './084-telegram-pairings.js';

describe('migration084CreateTelegramPairings telegram pairings', () => {
  it('creates idempotent transactional pairing state with status constraints', () => {
    const db = new Database(':memory:');
    migration084CreateTelegramPairings.up(db);
    expect(() => migration084CreateTelegramPairings.up(db)).not.toThrow();

    db.prepare(
      `INSERT INTO telegram_pairings
         (code, intent_key, intent_json, created_at, status)
       VALUES (?, ?, ?, ?, ?)`,
    ).run('0042', 'main', '"main"', '2026-08-07T00:00:00.000Z', 'pending');
    expect(db.prepare('SELECT code, status FROM telegram_pairings').get()).toEqual({
      code: '0042',
      status: 'pending',
    });
    expect(() =>
      db
        .prepare(
          `INSERT INTO telegram_pairings
             (code, intent_key, intent_json, created_at, status)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run('1234', 'main', '"main"', '2026-08-07T00:00:00.000Z', 'unknown'),
    ).toThrow();
    db.close();
  });
});
