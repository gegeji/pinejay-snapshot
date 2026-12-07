import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeFeedDb, openFeedDb } from '../feeds/db.js';
import { localDateStartUtc, parseEmailSearch, readEmailPage, searchEmails } from './agent-reads.js';
import { createEmailGate } from './gate-runner.js';
import type { EmailGateOutcome } from './gate.js';
import { createEmailHttpHandler } from './http-service.js';
import { insertEmailItems, selectEmailsByIds, type EmailItemInput } from './queries.js';

let tmpDir: string;
let db: ReturnType<typeof openFeedDb>;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-email-reads-'));
  db = openFeedDb(path.join(tmpDir, 'feed.db'));
});

afterEach(() => {
  closeFeedDb(db);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function email(overrides: Partial<EmailItemInput>): EmailItemInput {
  return {
    account: 'personal',
    account_label: 'Personal',
    message_id: overrides.message_id ?? 'm',
    from_email: 'sender@example.test',
    from_name: 'Sender',
    subject: 'Subject',
    body: 'Body',
    received_at: '2026-03-01T00:00:00.000Z',
    fetched_at: '2026-03-01T00:01:00.000Z',
    ...overrides,
  };
}

function seed(): void {
  insertEmailItems(db, [
    email({
      message_id: 'a',
      from_name: 'Finance Office',
      from_email: 'finance@school.example',
      subject: 'Reimbursement received',
      body: 'Your claim is complete. Payment expected before December 3.',
      received_at: '2026-03-02T09:00:00.000Z',
    }),
    email({
      message_id: 'b',
      account: 'work',
      account_label: 'Work',
      from_email: 'noreply@builds.example',
      subject: 'Build 100% green',
      body: 'All checks passed.',
      received_at: '2026-03-03T09:00:00.000Z',
    }),
    email({
      message_id: 'c',
      subject: 'Library hold',
      body: `${'x'.repeat(13000)} tail`,
      received_at: '2026-03-04T09:00:00.000Z',
    }),
  ]);
}

describe('mail search for entry groups', () => {
  it('lists newest first with snippets and pages through the rest', () => {
    seed();
    const first = searchEmails(db, { limit: 2, offset: 0 });
    expect(first.total).toBe(3);
    expect(first.items.map((item) => item.subject)).toEqual(['Library hold', 'Build 100% green']);
    expect(first.next_offset).toBe(2);
    expect(first.items[0].snippet.length).toBeLessThanOrEqual(200);
    expect(first.items[0].body_length).toBe(13005);
    const second = searchEmails(db, { limit: 2, offset: 2 });
    expect(second.items.map((item) => item.subject)).toEqual(['Reimbursement received']);
    expect(second.next_offset).toBeNull();
  });

  it('requires every query word somewhere in subject, sender or body', () => {
    seed();
    expect(searchEmails(db, { query: 'claim December', limit: 10, offset: 0 }).items.map((i) => i.id)).toHaveLength(1);
    expect(searchEmails(db, { query: 'claim green', limit: 10, offset: 0 }).total).toBe(0);
    expect(searchEmails(db, { query: 'finance', limit: 10, offset: 0 }).total).toBe(1);
  });

  it('treats % and _ in the query as text', () => {
    seed();
    expect(searchEmails(db, { query: '100%', limit: 10, offset: 0 }).items.map((i) => i.subject)).toEqual([
      'Build 100% green',
    ]);
    expect(searchEmails(db, { query: '_', limit: 10, offset: 0 }).total).toBe(0);
  });

  it('filters by sender, account and received time', () => {
    seed();
    expect(searchEmails(db, { from: 'school.example', limit: 10, offset: 0 }).total).toBe(1);
    expect(searchEmails(db, { account: 'Work', limit: 10, offset: 0 }).total).toBe(1);
    const window = searchEmails(db, {
      sinceUtc: '2026-03-03T00:00:00.000Z',
      untilUtc: '2026-03-04T00:00:00.000Z',
      limit: 10,
      offset: 0,
    });
    expect(window.items.map((i) => i.subject)).toEqual(['Build 100% green']);
  });

  it('reads one message in pages with the next offset', () => {
    seed();
    const [long] = searchEmails(db, { query: 'Library', limit: 1, offset: 0 }).items;
    const page = readEmailPage(db, long.id, 0)!;
    expect(page.body).toHaveLength(12000);
    expect(page.next_offset).toBe(12000);
    expect(page.total_length).toBe(13005);
    const rest = readEmailPage(db, long.id, 12000)!;
    expect(rest.body.endsWith('tail')).toBe(true);
    expect(rest.next_offset).toBeNull();
    expect(readEmailPage(db, 9999, 0)).toBeNull();
  });

  it('turns a local date into the start of that day in the install time zone', () => {
    expect(localDateStartUtc('2026-03-03', 'Asia/Shanghai')).toBe('2026-03-02T16:00:00.000Z');
    expect(localDateStartUtc('2026-07-01', 'America/New_York')).toBe('2026-07-01T04:00:00.000Z');
    const parsed = parseEmailSearch(new URLSearchParams({ since: '2026-03-03', until: '2026-03-03' }), 'Asia/Shanghai');
    expect(parsed).toMatchObject({ sinceUtc: '2026-03-02T16:00:00.000Z', untilUtc: '2026-03-03T16:00:00.000Z' });
  });

  it('rejects malformed arguments with a message', () => {
    expect(parseEmailSearch(new URLSearchParams({ limit: '31' }), 'UTC')).toMatch(/limit/);
    expect(parseEmailSearch(new URLSearchParams({ since: 'last week' }), 'UTC')).toMatch(/since/);
    expect(parseEmailSearch(new URLSearchParams({ q: 'x'.repeat(201) }), 'UTC')).toMatch(/at most/);
  });
});

describe('mail service access', () => {
  let server: http.Server;
  let base: string;
  let entryGroups: Set<string>;
  const identities: Record<string, string> = {
    'bearer-digest': 'feed_intel',
    'bearer-soul': 'soul_agent',
    'bearer-other': 'qa_agent',
  };

  beforeEach(async () => {
    seed();
    entryGroups = new Set(['soul_agent']);
    server = http.createServer(
      createEmailHttpHandler(db, (bearer) => (identities[bearer] ? { agentGroupId: identities[bearer] } : null), {
        entryReadGroups: () => entryGroups,
        timezone: () => 'UTC',
        gate: createEmailGate({
          db: () => db,
          models: { structuredTurn: () => Promise.reject(new Error('not used')) },
          settings: {
            gateEnabled: () => true,
            model: () => 'gpt-5.6-terra',
            bodiesEnabled: () => true,
          },
          judge: async (): Promise<EmailGateOutcome> => ({
            verdict: 'normal',
            suspicionKinds: [],
            category: 'billing',
            deadlines: [],
            userAction: null,
            failure: null,
            durationMs: 1,
            usage: null,
          }),
          recordEvent: () => undefined,
        }),
      }),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  const call = (bearer: string, pathAndQuery: string, init: RequestInit = {}) =>
    fetch(`${base}${pathAndQuery}`, { ...init, headers: { authorization: `Bearer ${bearer}` } });

  it('lets an entry group search and read', async () => {
    const search = await call('bearer-soul', '/email/search?q=claim');
    expect(search.status).toBe(200);
    const { items } = (await search.json()) as { items: Array<{ id: number }> };
    expect(items).toHaveLength(1);
    const message = await call('bearer-soul', `/email/message?id=${items[0].id}`);
    expect(message.status).toBe(200);
    expect(((await message.json()) as { body: string }).body).toContain('Payment expected');
  });

  it('refuses the digest routes and every write to an entry group', async () => {
    const ids = selectEmailsByIds(db, [1, 2])
      .map((item) => item.id)
      .join(',');
    expect((await call('bearer-soul', `/email/items?ids=${ids}`)).status).toBe(403);
    expect((await call('bearer-soul', '/email/digest/check', { method: 'POST', body: '{}' })).status).toBe(403);
    expect((await call('bearer-soul', '/email/search', { method: 'POST', body: '{}' })).status).toBe(405);
  });

  it('refuses everything once the entry-read setting is emptied', async () => {
    entryGroups = new Set();
    expect((await call('bearer-soul', '/email/search')).status).toBe(403);
    expect((await call('bearer-soul', '/email/message?id=1')).status).toBe(403);
  });

  it('refuses a group that is neither the digest group nor an entry group', async () => {
    expect((await call('bearer-other', '/email/search')).status).toBe(403);
    expect((await call('bearer-other', '/email/message?id=1')).status).toBe(403);
    expect((await call('missing', '/email/search')).status).toBe(401);
  });

  it('keeps the digest group on its own routes', async () => {
    const ids = selectEmailsByIds(db, [1])
      .map((item) => item.id)
      .join(',');
    expect((await call('bearer-digest', `/email/items?ids=${ids}`)).status).toBe(200);
  });
});
