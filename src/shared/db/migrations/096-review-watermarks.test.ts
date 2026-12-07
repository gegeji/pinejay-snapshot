import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb } from '../connection.js';
import { migration096AddReviewAnalyzedAndAppliedSeq } from './096-review-watermarks.js';

beforeEach(() => {
  const db = initTestDb();
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      review_last_seq INTEGER
    );
    INSERT INTO sessions (id, review_last_seq) VALUES ('legacy', 17), ('fresh', NULL);
  `);
});

afterEach(() => closeDb());

describe('migration 096: split review watermarks', () => {
  it('adds nullable analysis and application sequence columns', () => {
    migration096AddReviewAnalyzedAndAppliedSeq.up(getDb());
    const columns = getDb().prepare('PRAGMA table_info(sessions)').all() as Array<{
      name: string;
      notnull: number;
      type: string;
    }>;

    for (const name of ['review_analyzed_seq', 'review_applied_seq']) {
      const column = columns.find((candidate) => candidate.name === name);
      expect(column).toMatchObject({ name, notnull: 0, type: 'INTEGER' });
    }
  });

  it('backfills both split watermarks from the legacy review_last_seq', () => {
    migration096AddReviewAnalyzedAndAppliedSeq.up(getDb());
    expect(
      getDb()
        .prepare('SELECT review_last_seq, review_analyzed_seq, review_applied_seq FROM sessions WHERE id = ?')
        .get('legacy'),
    ).toEqual({ review_last_seq: 17, review_analyzed_seq: 17, review_applied_seq: 17 });
    expect(
      getDb().prepare('SELECT review_analyzed_seq, review_applied_seq FROM sessions WHERE id = ?').get('fresh'),
    ).toEqual({ review_analyzed_seq: null, review_applied_seq: null });
  });

  it('is idempotent and never overwrites a newer split watermark', () => {
    migration096AddReviewAnalyzedAndAppliedSeq.up(getDb());
    getDb().prepare('UPDATE sessions SET review_analyzed_seq = 25, review_applied_seq = 20 WHERE id = ?').run('legacy');

    migration096AddReviewAnalyzedAndAppliedSeq.up(getDb());
    expect(
      getDb().prepare('SELECT review_analyzed_seq, review_applied_seq FROM sessions WHERE id = ?').get('legacy'),
    ).toEqual({ review_analyzed_seq: 25, review_applied_seq: 20 });
  });
});
