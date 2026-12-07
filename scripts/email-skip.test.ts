import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, initDb } from '../src/shared/db/connection.js';
import { runMigrations } from '../src/shared/db/migrations/index.js';
import { closeFeedDb, openFeedDb } from '../src/extensions/feeds/db.js';
import {
  insertEmailItems,
  markEmailsSuppressed,
  markEmailsSummarized,
  type EmailItemInput,
} from '../src/extensions/email/queries.js';
import { parseEmailSkipArgs, runEmailSkip, type EmailSkipPaths } from './email-skip.js';

let tmpDir: string;
let paths: EmailSkipPaths;

function email(message_id: string, received_at: string, account = 'personal@example.test'): EmailItemInput {
  return {
    account,
    account_label: account,
    message_id,
    from_email: 'sender@example.test',
    subject: message_id,
    body: 'Body',
    received_at,
    fetched_at: received_at,
  };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-email-skip-'));
  paths = { feedDbPath: path.join(tmpDir, 'feed.db'), centralDbPath: path.join(tmpDir, 'v2.db') };
  runMigrations(initDb(paths.centralDbPath));
  closeDb();

  const feed = openFeedDb(paths.feedDbPath);
  insertEmailItems(feed, [
    email('old-a', '2026-09-20T01:00:00.000Z'),
    email('old-b', '2026-09-30T15:59:59.999Z', 'work@example.test'),
    email('at-cutoff', '2026-09-30T16:00:00.000Z'),
    email('new', '2026-10-01T02:00:00.000Z'),
    email('old-summarized', '2026-09-21T01:00:00.000Z'),
    email('old-suppressed', '2026-09-22T01:00:00.000Z'),
  ]);
  const id = (messageId: string) =>
    (feed.prepare('SELECT id FROM email_items WHERE message_id=?').get(messageId) as { id: number }).id;
  markEmailsSummarized(feed, [id('old-summarized')], '2026-09-21T09:00:00.000Z');
  markEmailsSuppressed(
    feed,
    [{ id: id('old-suppressed'), reason: 'expired_event', detail: 'past' }],
    '2026-09-22T09:00:00.000Z',
  );
  closeFeedDb(feed);
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function rows(): Array<Record<string, unknown>> {
  const feed = new Database(paths.feedDbPath, { readonly: true });
  try {
    return feed
      .prepare(
        'SELECT message_id, summarized_at, disposition, disposition_at, disposition_reason, disposition_actor FROM email_items ORDER BY message_id',
      )
      .all() as Array<Record<string, unknown>>;
  } finally {
    feed.close();
  }
}

function auditEvents(): Array<Record<string, unknown>> {
  const central = new Database(paths.centralDbPath, { readonly: true });
  try {
    return central
      .prepare(
        "SELECT actor_id, action, status, target_kind, metadata_json FROM audit_events WHERE action='email.items-skipped'",
      )
      .all() as Array<Record<string, unknown>>;
  } finally {
    central.close();
  }
}

const args = {
  cutoff: '2026-09-30T16:00:00.000Z',
  reason: '国庆前积压不再摘要',
  actor: 'user:test',
};

describe('email-skip maintenance command', () => {
  it('parses and normalizes the cutoff and rejects incomplete input', () => {
    expect(
      parseEmailSkipArgs(['--before', '2026-10-01T00:00:00+08:00', '--reason', ' r ', '--actor', 'u', '--dry-run']),
    ).toEqual({ cutoff: '2026-09-30T16:00:00.000Z', reason: 'r', actor: 'u', dryRun: true });
    expect(() => parseEmailSkipArgs(['--before', '2026-10-01T00:00:00Z', '--reason', 'r'])).toThrow(/Usage/);
    expect(() => parseEmailSkipArgs(['--before', 'yesterday', '--reason', 'r', '--actor', 'u'])).toThrow(
      /Invalid cutoff/,
    );
    expect(() => parseEmailSkipArgs(['--force'])).toThrow(/Unknown argument/);
  });

  it('dry run reports pending rows before the cutoff per account and writes nothing', () => {
    const before = rows();
    const output = runEmailSkip({ ...args, dryRun: true }, paths);

    expect(output).toContain('[dry run] Pending emails received before 2026-09-30T16:00:00.000Z: 2');
    expect(output).toContain('personal@example.test: 1 (received 2026-09-20T01:00:00.000Z .. 2026-09-20T01:00:00.000Z');
    expect(output).toContain('work@example.test: 1 (received 2026-09-30T15:59:59.999Z .. 2026-09-30T15:59:59.999Z');
    expect(rows()).toEqual(before);
    expect(auditEvents()).toEqual([]);
  });

  it('skips only pending rows received strictly before the cutoff and records one audit event', () => {
    const output = runEmailSkip({ ...args, dryRun: false }, paths, new Date('2026-10-03T12:00:00.000Z'));
    expect(output).toMatch(/^Skipped 2\./);

    const skipped = {
      summarized_at: null,
      disposition: 'skipped',
      disposition_at: '2026-10-03T12:00:00.000Z',
      disposition_reason: '国庆前积压不再摘要',
      disposition_actor: 'user:test',
    };
    expect(rows()).toEqual([
      expect.objectContaining({ message_id: 'at-cutoff', disposition: null }),
      expect.objectContaining({ message_id: 'new', disposition: null }),
      { message_id: 'old-a', ...skipped },
      { message_id: 'old-b', ...skipped },
      expect.objectContaining({ message_id: 'old-summarized', disposition: 'summarized' }),
      expect.objectContaining({
        message_id: 'old-suppressed',
        disposition: 'suppressed',
        disposition_reason: 'expired_event: past',
      }),
    ]);

    const events = auditEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actor_id: 'user:test',
      action: 'email.items-skipped',
      status: 'succeeded',
      target_kind: 'email_items',
    });
    expect(JSON.parse(events[0]!.metadata_json as string)).toMatchObject({
      cutoff: '2026-09-30T16:00:00.000Z',
      count: 2,
      minId: 1,
      maxId: 2,
      reason: '国庆前积压不再摘要',
      dispositionAt: '2026-10-03T12:00:00.000Z',
    });

    expect(runEmailSkip({ ...args, dryRun: false }, paths)).toMatch(/^Skipped 0\./);
    expect(auditEvents()).toHaveLength(1);
  });

  it('refuses a feed.db the Host has not migrated to dispositions', () => {
    const legacyPath = path.join(tmpDir, 'legacy.db');
    const legacy = new Database(legacyPath);
    legacy.exec('CREATE TABLE email_items (id INTEGER PRIMARY KEY, received_at TEXT, summarized_at TEXT)');
    legacy.close();
    expect(() => runEmailSkip({ ...args, dryRun: true }, { ...paths, feedDbPath: legacyPath })).toThrow(
      /no disposition column/,
    );
  });
});
