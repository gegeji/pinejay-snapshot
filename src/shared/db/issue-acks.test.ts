import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb } from './connection.js';
import { clearIssueAck, getAllIssueAcks, getIssueAck, setIssueAck } from './issue-acks.js';
import { initMigratedTestDb } from './__tests__/migrated-test-db.js';

describe('issue-acks accessors', () => {
  beforeEach(() => {
    initMigratedTestDb();
  });
  afterEach(() => closeDb());

  it('set then get round-trips the row', () => {
    setIssueAck('issue-v1-abc', '2026-08-10T00:00:00.000Z', 'known flaky provider', '2026-08-03T00:00:00.000Z');
    expect(getIssueAck('issue-v1-abc')).toEqual({
      issue_key: 'issue-v1-abc',
      until: '2026-08-10T00:00:00.000Z',
      reason: 'known flaky provider',
      created_at: '2026-08-03T00:00:00.000Z',
    });
  });

  it('setting again on the same issueKey replaces rather than duplicates', () => {
    setIssueAck('issue-v1-abc', '2026-08-10T00:00:00.000Z', 'first reason', '2026-08-03T00:00:00.000Z');
    setIssueAck('issue-v1-abc', '2026-08-20T00:00:00.000Z', 'extended reason', '2026-08-05T00:00:00.000Z');
    expect(getAllIssueAcks()).toHaveLength(1);
    expect(getIssueAck('issue-v1-abc')).toMatchObject({ until: '2026-08-20T00:00:00.000Z', reason: 'extended reason' });
  });

  it('clearIssueAck deletes the row (early release)', () => {
    setIssueAck('issue-v1-abc', '2026-08-10T00:00:00.000Z', null, '2026-08-03T00:00:00.000Z');
    clearIssueAck('issue-v1-abc');
    expect(getIssueAck('issue-v1-abc')).toBeUndefined();
    expect(getAllIssueAcks()).toEqual([]);
  });
});
