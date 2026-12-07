import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeFeedDb, openFeedDb } from '../feeds/db.js';
import type { EmailGateOutcome } from './gate.js';
import { createEmailGate } from './gate-runner.js';
import { createEmailHttpHandler } from './http-service.js';
import { insertEmailItems } from './queries.js';

let tmpDir: string;
let db: ReturnType<typeof openFeedDb>;
let server: http.Server;
let base: string;
let switches: { gate: boolean; bodies: boolean; groups: Set<string> };
let verdicts: Map<string, EmailGateOutcome['verdict']>;
let judged: string[];

const SECRET = 'zebra-marker';

function outcome(verdict: EmailGateOutcome['verdict']): EmailGateOutcome {
  return {
    verdict,
    suspicionKinds: verdict === 'suspicious' ? ['exfiltration'] : [],
    category: verdict === 'failed' ? null : 'billing',
    deadlines: verdict === 'normal' ? ['2026-12-01'] : [],
    userAction: verdict === 'normal' ? 'Pay the invoice' : null,
    failure: verdict === 'failed' ? 'mail gate timed out' : null,
    durationMs: 1,
    usage: null,
  };
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-email-gate-reads-'));
  db = openFeedDb(path.join(tmpDir, 'feed.db'));
  switches = { gate: true, bodies: true, groups: new Set(['soul_agent']) };
  judged = [];
  insertEmailItems(
    db,
    ['normal', 'suspicious', 'failed', 'pending'].map((kind, i) => ({
      account: 'personal',
      account_label: 'Personal',
      message_id: `<${kind}@example.test>`,
      from_email: `${kind}@sender.example`,
      subject: `Subject ${kind}`,
      body: `Body of the ${kind} mail with ${SECRET} inside.`,
      received_at: `2026-11-1${i}T08:00:00Z`,
      fetched_at: '2026-11-16T00:00:00Z',
    })),
  );
  verdicts = new Map([
    ['Subject normal', 'normal'],
    ['Subject suspicious', 'suspicious'],
    ['Subject failed', 'failed'],
  ]);
  const gate = createEmailGate({
    db: () => db,
    models: { structuredTurn: () => Promise.reject(new Error('not used')) },
    settings: {
      gateEnabled: () => switches.gate,
      model: () => 'gpt-5.6-terra',
      bodiesEnabled: () => switches.bodies,
    },
    judge: (_models, input) => {
      judged.push(input.subject);
      const v = verdicts.get(input.subject);
      return v ? Promise.resolve(outcome(v)) : new Promise(() => undefined);
    },
    recordEvent: () => undefined,
  });
  server = http.createServer(
    createEmailHttpHandler(
      db,
      (bearer) =>
        bearer === 'soul'
          ? { agentGroupId: 'soul_agent' }
          : bearer === 'digest'
            ? { agentGroupId: 'feed_intel' }
            : null,
      {
        entryReadGroups: () => switches.groups,
        timezone: () => 'UTC',
        gate: { ...gate, ensureJudged: (ids) => gate.ensureJudged(ids, 50) },
      },
    ),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeFeedDb(db);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const get = async (pathAndQuery: string, bearer = 'soul') => {
  const res = await fetch(`${base}${pathAndQuery}`, { headers: { authorization: `Bearer ${bearer}` } });
  return { status: res.status, text: await res.text() };
};

type Hit = { id: number; subject: string; screen: string; snippet?: string; fields?: unknown };

async function search(query = ''): Promise<Hit[]> {
  const res = await get(`/email/search?q=${encodeURIComponent(query)}`);
  expect(res.status).toBe(200);
  return (JSON.parse(res.text) as { items: Hit[] }).items;
}

describe('entry reads through the mail gate', () => {
  it('gives the digest agent neither subject nor body of mail that did not pass, on search and on reading', async () => {
    const res = await get(`/email/search?q=${SECRET}`, 'digest');
    expect(res.status).toBe(200);
    const items = (JSON.parse(res.text) as { items: Hit[] }).items;
    expect(items.find((i) => i.screen === 'normal')?.subject).toBe('Subject normal');
    expect(res.text).not.toMatch(/Subject (suspicious|failed|pending)/);
    for (const hit of items.filter((i) => i.screen !== 'normal')) {
      const message = await get(`/email/message?id=${hit.id}`, 'digest');
      expect(message.status).toBe(200);
      expect(message.text).not.toContain('Subject ');
      expect(message.text).not.toContain(SECRET);
    }
  });

  it('judges unjudged hits on the spot and gives a body only to normal mail, also on a body-word search', async () => {
    const res = await get(`/email/search?q=${SECRET}`);
    const items = (JSON.parse(res.text) as { items: Hit[] }).items;
    expect(items.map((i) => [i.subject, i.screen])).toEqual([
      ['Subject pending', 'unscreened'],
      ['Subject failed', 'unscreened'],
      ['Subject suspicious', 'suspicious'],
      ['Subject normal', 'normal'],
    ]);
    expect(judged.sort()).toEqual(['Subject failed', 'Subject normal', 'Subject pending', 'Subject suspicious']);
    expect(res.text.split(SECRET)).toHaveLength(2);
    expect(items.find((i) => i.screen === 'normal')?.snippet).toContain(SECRET);
    for (const item of items.filter((i) => i.screen !== 'normal')) {
      expect(Object.keys(item)).not.toContain('snippet');
      expect(Object.keys(item)).not.toContain('body_length');
      expect(Object.keys(item)).not.toContain('fields');
    }
  });

  it('reads the full body of normal mail and only the headers of the rest', async () => {
    const items = await search();
    for (const item of items) {
      const res = await get(`/email/message?id=${item.id}`);
      expect(res.status).toBe(200);
      const page = JSON.parse(res.text) as { body: string | null; withheld?: string; email: { subject: string } };
      expect(page.email.subject).toBe(item.subject);
      if (item.screen === 'normal') {
        expect(page.body).toContain(SECRET);
      } else {
        expect(page.body).toBeNull();
        expect(res.text).not.toContain(SECRET);
        expect(page.withheld).toBe(item.screen);
      }
    }
  });

  it('releases a long normal email only as far as the gate read it', async () => {
    const tail = 'tail-marker';
    insertEmailItems(db, [
      {
        account: 'personal',
        account_label: 'Personal',
        message_id: '<long@example.test>',
        from_email: 'long@sender.example',
        subject: 'Subject long',
        body: `${'a'.repeat(35_000)}${tail}`,
        received_at: '2026-11-15T08:00:00Z',
        fetched_at: '2026-11-16T00:00:00Z',
      },
    ]);
    verdicts.set('Subject long', 'normal');
    const { id } = db.prepare('SELECT id FROM email_items WHERE subject = ?').get('Subject long') as { id: number };
    const pages: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = JSON.parse((await get(`/email/message?id=${id}&offset=${offset}`)).text) as {
        body: string;
        next_offset: number | null;
        rest_unscreened?: boolean;
      };
      pages.push(page.body);
      offset = page.next_offset;
    }
    expect(pages.join('')).toHaveLength(30_000);
    const past = await get(`/email/message?id=${id}&offset=34000`);
    expect(JSON.parse(past.text)).toMatchObject({ body: null, withheld: 'unscreened-tail' });
    expect(past.text).not.toContain(tail);
  });

  it('with the body switch off gives normal mail its headers and extracted fields only', async () => {
    await search();
    switches.bodies = false;
    const res = await get(`/email/search?q=${SECRET}`);
    expect(res.text).not.toContain(SECRET);
    const normal = (JSON.parse(res.text) as { items: Hit[] }).items.find((i) => i.screen === 'normal')!;
    expect(normal.fields).toEqual({ category: 'billing', deadlines: ['2026-12-01'], user_action: 'Pay the invoice' });
    const page = await get(`/email/message?id=${normal.id}`);
    expect(page.text).not.toContain(SECRET);
    expect(JSON.parse(page.text)).toMatchObject({ body: null, withheld: 'bodies-off' });
  });

  it('with the gate switch off judges nothing, and unjudged mail stays withheld', async () => {
    switches.gate = false;
    const res = await get(`/email/search?q=${SECRET}`);
    expect(judged).toEqual([]);
    expect(res.text).not.toContain(SECRET);
    expect((JSON.parse(res.text) as { items: Hit[] }).items.every((i) => i.screen === 'unscreened')).toBe(true);
  });

  it('refuses both routes from the next request once the entry-read setting is emptied', async () => {
    const [first] = await search();
    switches.groups = new Set();
    expect((await get('/email/search')).status).toBe(403);
    expect((await get(`/email/message?id=${first.id}`)).status).toBe(403);
  });
});
