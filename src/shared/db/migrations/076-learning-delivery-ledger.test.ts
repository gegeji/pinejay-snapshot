import Database from 'better-sqlite3';
import { describe, expect, test } from 'vitest';

import { migration076CreateLearningDeliveryLedger } from './076-learning-delivery-ledger.js';

describe('migration076CreateLearningDeliveryLedger learning delivery ledger', () => {
  test('creates the append-only reconciliation ledger and indexes', () => {
    const db = new Database(':memory:');
    migration076CreateLearningDeliveryLedger.up(db);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'learning_delivery_ledger'").get(),
    ).toEqual({ name: 'learning_delivery_ledger' });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND tbl_name = 'learning_delivery_ledger'",
        )
        .get(),
    ).toEqual({ count: 4 });
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'learning_history_annotations'").get(),
    ).toEqual({ name: 'learning_history_annotations' });
    db.close();
  });
});
