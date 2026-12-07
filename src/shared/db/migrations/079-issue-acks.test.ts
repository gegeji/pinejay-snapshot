import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration079CreateIssueAcks } from './079-issue-acks.js';

describe('migration079CreateIssueAcks issue-acks', () => {
  it('creates issue_acks with issue_key as primary key and an until index', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');

    migration079CreateIssueAcks.up(db);

    db.prepare(
      "INSERT INTO issue_acks (issue_key, until, reason, created_at) VALUES ('issue-v1-abc', '2026-08-10T00:00:00.000Z', 'known flaky provider', '2026-08-03T00:00:00.000Z')",
    ).run();

    expect(db.prepare('SELECT * FROM issue_acks WHERE issue_key = ?').get('issue-v1-abc')).toEqual({
      issue_key: 'issue-v1-abc',
      until: '2026-08-10T00:00:00.000Z',
      reason: 'known flaky provider',
      created_at: '2026-08-03T00:00:00.000Z',
    });

    expect(() =>
      db
        .prepare(
          "INSERT INTO issue_acks (issue_key, until, reason, created_at) VALUES ('issue-v1-abc', '2026-08-11T00:00:00.000Z', null, '2026-08-03T00:00:00.000Z')",
        )
        .run(),
    ).toThrow();

    const indexNames = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]
    ).map((row) => row.name);
    expect(indexNames).toContain('idx_issue_acks_until');

    db.close();
  });
});
