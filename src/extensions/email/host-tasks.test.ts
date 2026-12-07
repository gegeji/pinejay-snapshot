import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeFeedDb, openFeedDb } from '../feeds/db.js';
import type { EmailFetchContext } from './fetcher.js';
import { runEmailFetchTask } from './host-tasks.js';
import { insertEmailItems, selectPendingEmails, type EmailItemInput } from './queries.js';

let tmpDir: string;
let db: ReturnType<typeof openFeedDb>;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-email-host-tasks-'));
  db = openFeedDb(path.join(tmpDir, 'feed.db'));
});

afterEach(() => {
  closeFeedDb(db);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('email host tasks', () => {
  it('records one fetch-completed event with per-account counts and no message fields', async () => {
    const recordEvent = vi.fn();
    const times = [new Date('2026-05-09T00:00:00.000Z'), new Date('2026-05-09T00:00:02.500Z')];
    await runEmailFetchTask(db, {
      accounts: [],
      urgent: { urgent_senders: [], urgent_keywords: [] },
      delivery: null,
      since: new Date('2026-05-08T00:00:00.000Z'),
      now: () => times.shift() ?? new Date('2026-05-09T00:00:02.500Z'),
      recordEvent,
      fetchEmails: async (_accounts, _since, context) => {
        context.onAccountResult?.({
          account: 'gmail',
          type: 'gmail',
          status: 'ok',
          fetched: 1,
          listed: 30,
          alreadyStored: 29,
          deferred: 0,
          failedMessages: 0,
          cooldownMs: null,
        });
        context.reportIncomplete?.('qq');
        context.onAccountResult?.({
          account: 'qq',
          type: 'imap',
          status: 'cooldown',
          fetched: 0,
          listed: null,
          alreadyStored: null,
          deferred: 0,
          failedMessages: 0,
          cooldownMs: 60_000,
        });
        return [
          {
            account: 'gmail',
            account_label: 'Gmail',
            message_id: '<n1@example.test>',
            from_email: 'sender@example.test',
            subject: 'Private subject',
            body: 'Private body',
            received_at: '2026-05-08T23:00:00.000Z',
            fetched_at: '2026-05-09T00:00:01.000Z',
            provider_id: 'n1',
          },
        ];
      },
    });

    expect(recordEvent).toHaveBeenCalledTimes(1);
    const input = recordEvent.mock.calls[0]![0];
    expect(input).toMatchObject({
      severity: 'info',
      detail: {
        kind: 'email.fetch-completed',
        inserted: 1,
        complete: false,
        lookbackHours: 24,
        durationMs: 2500,
        accounts: [
          expect.objectContaining({ account: 'gmail', status: 'ok', listed: 30, alreadyStored: 29, fetched: 1 }),
          expect.objectContaining({ account: 'qq', status: 'cooldown', cooldownMs: 60_000 }),
        ],
      },
    });
    expect(JSON.stringify(input)).not.toMatch(/Private|sender@example/);
  });

  it('tells the next fetch which Gmail ids the previous fetch stored', async () => {
    const account = { id: 'gmail', type: 'gmail' as const, label: 'Gmail', credentialsDir: '/tmp/gmail' };
    const seen: Array<Set<string>> = [];
    const fetchEmails = vi.fn(async (_accounts: unknown, _since: Date, context: EmailFetchContext) => {
      seen.push(context.storedProviderIds?.('gmail', ['g1', 'g2']) ?? new Set());
      return [
        {
          account: 'gmail',
          account_label: 'Gmail',
          message_id: '<g1@example.test>',
          from_email: 'sender@example.test',
          subject: 'Hello',
          body: 'Body',
          received_at: '2026-05-08T01:00:00.000Z',
          fetched_at: '2026-05-08T01:05:00.000Z',
          provider_id: 'g1',
        },
      ];
    });
    const opts = {
      accounts: [account],
      urgent: { urgent_senders: [], urgent_keywords: [] },
      delivery: null,
      since: new Date('2026-05-08T00:00:00.000Z'),
      fetchEmails,
      recordEvent: vi.fn(),
    };

    await runEmailFetchTask(db, opts);
    await runEmailFetchTask(db, opts);

    expect(seen).toEqual([new Set(), new Set(['g1'])]);
  });

  it('stores fetched emails and triggers urgent delivery for urgent rows', async () => {
    const since = new Date('2026-05-08T00:00:00.000Z');
    const fetched: EmailItemInput = {
      account: 'school',
      account_label: 'School',
      message_id: 'deadline-1',
      from_email: 'alerts@school.example',
      from_name: 'School Alerts',
      subject: 'Deadline',
      body: 'Submit by Friday.',
      received_at: '2026-05-08T01:00:00.000Z',
      fetched_at: '2026-05-08T01:05:00.000Z',
      importance: 'normal',
      starred: false,
    };
    const fetchEmails = vi.fn().mockResolvedValue([fetched]);
    const pushUrgent = vi.fn().mockResolvedValue({ delivered: 1, platformMessageId: 'msg-1' });

    await expect(
      runEmailFetchTask(db, {
        accounts: [
          {
            id: 'school',
            type: 'imap',
            label: 'School',
            host: 'imap.school.example',
            port: 993,
            user: 'student@school.example',
            passwordFile: '/tmp/school-password',
            tls: true,
          },
        ],
        urgent: { urgent_senders: ['school.example'], urgent_keywords: [] },
        delivery: { logical_channel: 'email-digest' },
        fetchEmails,
        pushUrgent,
        recordEvent: vi.fn(),
        since,
      }),
    ).resolves.toEqual({ inserted: 1, urgent: 1, complete: true, incompleteAccounts: new Set() });

    const [row] = selectPendingEmails(db, { limit: 10 });
    expect(row).toMatchObject({
      account: 'school',
      message_id: 'deadline-1',
      from_email: 'alerts@school.example',
      subject: 'Deadline',
      urgent_pushed_at: null,
    });
    expect(pushUrgent).toHaveBeenCalledWith(
      db,
      [row!.id],
      expect.objectContaining({
        logicalChannelId: 'email-digest',
        urgency: { urgent_senders: ['school.example'], urgent_keywords: [] },
      }),
    );
  });

  it('still alerts on a new urgent mail behind a large unsummarized backlog', async () => {
    const since = new Date('2026-05-08T00:00:00.000Z');
    const backlog: EmailItemInput[] = [];
    for (let i = 0; i < 260; i++) {
      backlog.push({
        account: 'school',
        account_label: 'School',
        message_id: `backlog-${i}`,
        from_email: 'newsletter@example.com',
        from_name: 'Newsletter',
        subject: `Digest ${i}`,
        body: 'nothing urgent',
        received_at: `2026-05-0${1 + (i % 7)}T0${i % 10}:00:00.000Z`,
        fetched_at: '2026-05-08T00:00:00.000Z',
        importance: 'normal',
        starred: false,
      });
    }
    insertEmailItems(db, backlog);

    const fetched: EmailItemInput = {
      account: 'school',
      account_label: 'School',
      message_id: 'deadline-late',
      from_email: 'alerts@school.example',
      from_name: 'School Alerts',
      subject: 'Deadline',
      body: 'Submit by Friday.',
      received_at: '2026-05-09T09:00:00.000Z',
      fetched_at: '2026-05-09T09:05:00.000Z',
      importance: 'normal',
      starred: false,
    };
    const fetchEmails = vi.fn().mockResolvedValue([fetched]);
    const pushUrgent = vi.fn().mockResolvedValue({ delivered: 1, platformMessageId: 'msg-1' });

    const result = await runEmailFetchTask(db, {
      recordEvent: vi.fn(),
      accounts: [],
      urgent: { urgent_senders: ['school.example'], urgent_keywords: [] },
      delivery: { logical_channel: 'email-digest' },
      fetchEmails,
      pushUrgent,
      since,
    });

    expect(result.urgent).toBe(1);
    expect(pushUrgent).toHaveBeenCalledTimes(1);
  });
});
