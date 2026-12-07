import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeFeedDb, openFeedDb } from '../feeds/db.js';
import {
  insertEmailItems,
  markEmailsSummarized,
  markEmailsSuppressed,
  markUrgentEmailsPushed,
  selectedEmailsArePending,
  selectPendingEmails,
  selectPendingEmailStats,
  selectStoredProviderIds,
  selectUrgentCandidateEmails,
  type EmailItemInput,
} from './queries.js';

let tmpDir: string;
let db: ReturnType<typeof openFeedDb>;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-email-queries-'));
  db = openFeedDb(path.join(tmpDir, 'feed.db'));
});

afterEach(() => {
  closeFeedDb(db);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function email(overrides: Partial<EmailItemInput> = {}): EmailItemInput {
  return {
    account: 'personal@example.test',
    account_label: 'Personal',
    message_id: 'message-1',
    from_email: 'sender@example.test',
    from_name: 'Sender',
    subject: 'Subject',
    body: 'Body',
    received_at: '2026-05-08T01:00:00.000Z',
    fetched_at: '2026-05-08T01:05:00.000Z',
    importance: 'normal',
    starred: false,
    ...overrides,
  };
}

describe('email query helpers', () => {
  it('deduplicates email rows by account and message id', () => {
    expect(insertEmailItems(db, [email()])).toBe(1);
    expect(
      insertEmailItems(db, [
        email({
          from_name: 'Changed Sender',
          subject: 'Changed subject',
          body: 'Changed body',
          received_at: '2026-05-08T02:00:00.000Z',
          fetched_at: '2026-05-08T02:05:00.000Z',
          starred: true,
        }),
        email({
          account: 'work@example.test',
          account_label: 'Work',
        }),
      ]),
    ).toBe(1);

    const rows = db
      .prepare('SELECT account, message_id, from_name, subject, body, starred FROM email_items ORDER BY id ASC')
      .all();

    expect(rows).toEqual([
      {
        account: 'personal@example.test',
        message_id: 'message-1',
        from_name: 'Sender',
        subject: 'Subject',
        body: 'Body',
        starred: 0,
      },
      {
        account: 'work@example.test',
        message_id: 'message-1',
        from_name: 'Sender',
        subject: 'Subject',
        body: 'Body',
        starred: 0,
      },
    ]);
  });

  it('selects unsummarized rows oldest first and marks delivered rows summarized', () => {
    insertEmailItems(db, [
      email({
        message_id: 'newer',
        subject: 'Newer',
        received_at: '2026-05-08T03:00:00.000Z',
      }),
      email({
        message_id: 'older',
        subject: 'Older',
        received_at: '2026-05-08T01:00:00.000Z',
        from_name: null,
        importance: null,
      }),
      email({
        message_id: 'middle',
        subject: 'Middle',
        received_at: '2026-05-08T02:00:00.000Z',
        starred: true,
      }),
    ]);

    const selected = selectPendingEmails(db, { limit: 2 });

    expect(selected.map((item) => item.message_id)).toEqual(['older', 'middle']);
    expect(selected[0]).toMatchObject({
      from_name: null,
      importance: null,
      starred: false,
      summarized_at: null,
      urgent_pushed_at: null,
    });
    expect(selected[1]?.starred).toBe(true);

    markEmailsSummarized(
      db,
      selected.map((item) => item.id),
      '2026-05-08T04:00:00.000Z',
    );

    const remaining = selectPendingEmails(db, { limit: 10 });
    expect(remaining.map((item) => item.message_id)).toEqual(['newer']);
    expect(
      db.prepare('SELECT message_id, summarized_at FROM email_items WHERE summarized_at IS NOT NULL ORDER BY id').all(),
    ).toEqual([
      { message_id: 'older', summarized_at: '2026-05-08T04:00:00.000Z' },
      { message_id: 'middle', summarized_at: '2026-05-08T04:00:00.000Z' },
    ]);
  });

  it('caps an unsummarized batch by cumulative body bytes while keeping oldest-first order', () => {
    insertEmailItems(db, [
      email({ message_id: 'a', received_at: '2026-05-08T01:00:00.000Z', body: 'x'.repeat(100) }),
      email({ message_id: 'b', received_at: '2026-05-08T02:00:00.000Z', body: 'y'.repeat(100) }),
      email({ message_id: 'c', received_at: '2026-05-08T03:00:00.000Z', body: 'z'.repeat(100) }),
    ]);

    const capped = selectPendingEmails(db, { limit: 10, maxTotalBodyBytes: 250 });
    expect(capped.map((row) => row.message_id)).toEqual(['a', 'b']);
  });

  it('always includes the oldest row even when it alone exceeds the byte cap', () => {
    insertEmailItems(db, [
      email({ message_id: 'huge', received_at: '2026-05-08T01:00:00.000Z', body: 'h'.repeat(5000) }),
      email({ message_id: 'small', received_at: '2026-05-08T02:00:00.000Z', body: 's'.repeat(10) }),
    ]);

    const capped = selectPendingEmails(db, { limit: 10, maxTotalBodyBytes: 100 });
    expect(capped.map((row) => row.message_id)).toEqual(['huge']);
  });

  it('returns the full batch when no byte cap is supplied', () => {
    insertEmailItems(db, [
      email({ message_id: 'a', received_at: '2026-05-08T01:00:00.000Z', body: 'x'.repeat(5000) }),
      email({ message_id: 'b', received_at: '2026-05-08T02:00:00.000Z', body: 'y'.repeat(5000) }),
    ]);

    const all = selectPendingEmails(db, { limit: 10 });
    expect(all.map((row) => row.message_id)).toEqual(['a', 'b']);
  });

  it('uses the pending email index for oldest-first and newest-first selection', () => {
    for (const order of ['ASC', 'DESC']) {
      const plan = db
        .prepare(
          `
            EXPLAIN QUERY PLAN
            SELECT *
            FROM email_items
            WHERE disposition IS NULL
            ORDER BY datetime(received_at) ${order}, id ${order}
            LIMIT 10
          `,
        )
        .all() as Array<{ detail: string }>;

      const detail = plan.map((row) => row.detail).join('\n');
      expect(detail).toContain('idx_email_items_pending');
      expect(detail).not.toContain('USE TEMP B-TREE FOR ORDER BY');
    }
  });

  it('keeps suppressed and skipped emails out of every pending reader', () => {
    insertEmailItems(db, [
      email({ message_id: 'pending', received_at: '2026-05-08T03:00:00.000Z', importance: 'high' }),
      email({ message_id: 'suppressed', received_at: '2026-05-08T01:00:00.000Z', importance: 'high' }),
      email({ message_id: 'skipped', received_at: '2026-05-08T02:00:00.000Z', importance: 'high' }),
    ]);
    const ids = Object.fromEntries(
      (db.prepare('SELECT id, message_id FROM email_items').all() as Array<{ id: number; message_id: string }>).map(
        (row) => [row.message_id, row.id],
      ),
    );
    markEmailsSuppressed(
      db,
      [{ id: ids.suppressed!, reason: 'expired_event', detail: 'past' }],
      '2026-05-08T04:00:00.000Z',
    );
    db.prepare("UPDATE email_items SET disposition='skipped', disposition_at='x' WHERE id=?").run(ids.skipped);

    expect(selectPendingEmails(db, { limit: 10 }).map((row) => row.message_id)).toEqual(['pending']);
    expect(selectPendingEmailStats(db)).toEqual({ count: 1, oldestReceivedAt: '2026-05-08T03:00:00.000Z' });
    expect(selectUrgentCandidateEmails(db, { limit: 10 }).map((row) => row.id)).toEqual([ids.pending]);
    expect(selectedEmailsArePending(db, [ids.pending!])).toBe(true);
    expect(selectedEmailsArePending(db, [ids.pending!, ids.skipped!])).toBe(false);
    expect(
      db.prepare('SELECT summarized_at, disposition_reason FROM email_items WHERE id=?').get(ids.suppressed),
    ).toEqual({ summarized_at: null, disposition_reason: 'expired_event: past' });
  });

  it('records delivered digests as both summarized_at and the summarized disposition', () => {
    insertEmailItems(db, [email({ message_id: 'a' }), email({ message_id: 'b' })]);
    const [a, b] = selectPendingEmails(db, { limit: 10 });
    markEmailsSuppressed(db, [{ id: b!.id, reason: 'duplicate_notice', detail: 'dup' }], '2026-05-08T03:00:00.000Z');
    markEmailsSuppressed(db, [{ id: b!.id, reason: 'expired_event', detail: 'later' }], '2026-05-08T03:30:00.000Z');
    markEmailsSummarized(db, [a!.id], '2026-05-08T04:00:00.000Z', 'email_digest_operations.id=op-1');

    expect(
      db
        .prepare(
          'SELECT summarized_at, disposition, disposition_at, disposition_reason, disposition_actor FROM email_items ORDER BY id',
        )
        .all(),
    ).toEqual([
      {
        summarized_at: '2026-05-08T04:00:00.000Z',
        disposition: 'summarized',
        disposition_at: '2026-05-08T04:00:00.000Z',
        disposition_reason: 'email_digest_operations.id=op-1',
        disposition_actor: 'host:email-digest',
      },
      {
        summarized_at: null,
        disposition: 'suppressed',
        disposition_at: '2026-05-08T03:00:00.000Z',
        disposition_reason: 'duplicate_notice: dup',
        disposition_actor: 'host:email-digest',
      },
    ]);
  });

  it('reports pending backlog depth and oldest received time', () => {
    expect(selectPendingEmailStats(db)).toEqual({ count: 0, oldestReceivedAt: null });

    insertEmailItems(db, [
      email({ message_id: 'newer', received_at: '2026-05-08T03:00:00.000Z' }),
      email({ message_id: 'older', received_at: '2026-05-08T01:00:00.000Z' }),
      email({ message_id: 'middle', received_at: '2026-05-08T02:00:00.000Z' }),
    ]);

    expect(selectPendingEmailStats(db)).toEqual({
      count: 3,
      oldestReceivedAt: '2026-05-08T01:00:00.000Z',
    });

    const oldest = selectPendingEmails(db, { limit: 1 });
    markEmailsSummarized(db, [oldest[0]!.id], '2026-05-08T04:00:00.000Z');

    expect(selectPendingEmailStats(db)).toEqual({
      count: 2,
      oldestReceivedAt: '2026-05-08T02:00:00.000Z',
    });
  });

  it('marks urgent push state independently from summary state', () => {
    insertEmailItems(db, [
      email({ message_id: 'urgent', importance: 'high' }),
      email({ message_id: 'normal', importance: 'normal' }),
    ]);
    const [urgent, normal] = selectPendingEmails(db, { limit: 10 });

    markUrgentEmailsPushed(db, [urgent!.id], '2026-05-08T05:00:00.000Z');
    markEmailsSummarized(db, [normal!.id], '2026-05-08T06:00:00.000Z');

    expect(
      db
        .prepare(
          `
            SELECT message_id, summarized_at, urgent_pushed_at
            FROM email_items
            ORDER BY message_id ASC
          `,
        )
        .all(),
    ).toEqual([
      {
        message_id: 'normal',
        summarized_at: '2026-05-08T06:00:00.000Z',
        urgent_pushed_at: null,
      },
      {
        message_id: 'urgent',
        summarized_at: null,
        urgent_pushed_at: '2026-05-08T05:00:00.000Z',
      },
    ]);
  });
});

describe('insertEmailItems cross-account duplicates', () => {
  type Row = {
    id: number;
    account: string;
    starred: number;
    importance: string | null;
    disposition: string | null;
    disposition_reason: string | null;
  };
  const rows = () =>
    db
      .prepare('SELECT id, account, starred, importance, disposition, disposition_reason FROM email_items ORDER BY id')
      .all() as Row[];

  it('keeps the first stored copy of a forwarded message and takes the copy star and importance', () => {
    insertEmailItems(db, [email({ account: 'gmail', message_id: '<Forwarded@Mail.example>', importance: 'normal' })]);
    insertEmailItems(db, [
      email({ account: 'qq', message_id: ' <forwarded@mail.example> ', starred: true, importance: 'high' }),
    ]);

    expect(rows()).toEqual([
      { id: 1, account: 'gmail', starred: 1, importance: 'high', disposition: null, disposition_reason: null },
      {
        id: 2,
        account: 'qq',
        starred: 1,
        importance: 'high',
        disposition: 'suppressed',
        disposition_reason: 'duplicate_message_id: kept email 1',
      },
    ]);
    expect(selectPendingEmails(db, { limit: 10 }).map((row) => row.id)).toEqual([1]);
    expect(selectUrgentCandidateEmails(db, { limit: 10 }).map((row) => row.id)).toEqual([1]);
  });

  it('drops a late copy of a message already summarized without touching the kept row', () => {
    insertEmailItems(db, [email({ account: 'gmail', message_id: '<late@mail.example>' })]);
    markEmailsSummarized(db, [1], '2026-05-08T02:00:00.000Z');
    insertEmailItems(db, [email({ account: 'qq', message_id: '<late@mail.example>', starred: true })]);

    expect(rows().map((row) => [row.id, row.starred, row.disposition])).toEqual([
      [1, 0, 'summarized'],
      [2, 1, 'suppressed'],
    ]);
  });

  it('dedupes copies arriving in the same fetch batch', () => {
    insertEmailItems(db, [
      email({ account: 'gmail', message_id: '<same@mail.example>' }),
      email({ account: 'qq', message_id: '<same@mail.example>' }),
    ]);

    expect(rows().map((row) => row.disposition)).toEqual([null, 'suppressed']);
  });

  it('never compares host-made fallback ids or copies within one account', () => {
    insertEmailItems(db, [
      email({ account: 'gmail', message_id: '18c2f0a9b1' }),
      email({ account: 'qq', message_id: '18c2f0a9b1' }),
      email({ account: 'qq', message_id: '<one@mail.example>' }),
      email({ account: 'qq', message_id: '<ONE@mail.example>' }),
    ]);

    expect(rows().map((row) => row.disposition)).toEqual([null, null, null, null]);
  });
});

describe('provider ids of stored mail', () => {
  it('reports a provider id as stored only after its email is written', () => {
    expect(selectStoredProviderIds(db, 'personal@example.test', ['g1', 'g2'])).toEqual(new Set());

    insertEmailItems(db, [email({ message_id: '<a@example.test>', provider_id: 'g1' })]);

    expect(selectStoredProviderIds(db, 'personal@example.test', ['g1', 'g2'])).toEqual(new Set(['g1']));
    expect(selectStoredProviderIds(db, 'other@example.test', ['g1'])).toEqual(new Set());
  });

  it('records the provider id of a message whose row was stored earlier without one', () => {
    insertEmailItems(db, [email({ message_id: '<a@example.test>' })]);

    expect(insertEmailItems(db, [email({ message_id: '<a@example.test>', provider_id: 'g1' })])).toBe(0);

    expect(selectStoredProviderIds(db, 'personal@example.test', ['g1'])).toEqual(new Set(['g1']));
  });
});
