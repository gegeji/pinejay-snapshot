import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { assertFeedActionCaller } from './caller.js';
import { closeFeedDb, openFeedDb } from './db.js';
import { createFeedHttpServer } from './http-server.js';
import { insertSource, upsertItems } from './queries.js';

const identities: Record<string, string> = {
  'bearer-feed': 'feed_intel',
  'bearer-soul': 'soul_agent',
  'bearer-other': 'qa_agent',
};

let tmpDir: string;
let db: ReturnType<typeof openFeedDb>;
let server: http.Server;
let base: string;
let entryGroups: Set<string>;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-feed-entry-'));
  db = openFeedDb(path.join(tmpDir, 'feed.db'));
  const sourceId = insertSource(db, { kind: 'rss', identifier: 'entry' });
  upsertItems(db, sourceId, [{ external_id: 'a', body: 'Item body', fetched_at: '2026-05-08T00:00:00.000Z' }]);
  entryGroups = new Set(['soul_agent']);
  server = createFeedHttpServer(db, {
    resolveBearerIdentity: (bearer) => (identities[bearer] ? { agentGroupId: identities[bearer] } : null),
    entryReadGroups: () => entryGroups,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeFeedDb(db);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const call = (bearer: string, pathAndQuery: string) =>
  fetch(`${base}${pathAndQuery}`, { headers: { authorization: `Bearer ${bearer}` } });

describe('feed service for entry groups', () => {
  it('serves the briefing reads to an entry group', async () => {
    expect((await call('bearer-soul', '/feed/recent-briefings?days=7')).status).toBe(200);
    expect((await call('bearer-soul', '/feed/briefing-search?q=anything')).status).toBe(200);
    expect((await call('bearer-soul', '/feed/item?id=1')).status).toBe(200);
  });

  it('refuses the feed group routes and the source supplement, which stores what it fetches', async () => {
    for (const route of ['/feed/pending', '/feed/curation-rules', '/feed/email-items?ids=1', '/feed/pool-today']) {
      expect((await call('bearer-soul', route)).status, route).toBe(403);
    }
    expect((await call('bearer-soul', '/feed/item?id=1&supplement=true')).status).toBe(403);
  });

  it('refuses feed writes, which go through system actions, for an entry group', () => {
    expect(() => assertFeedActionCaller({ agent_group_id: 'soul_agent' }, 'feed_record_feedback')).toThrow();
  });

  it('refuses every route once the entry-read setting is emptied', async () => {
    entryGroups = new Set();
    expect((await call('bearer-soul', '/feed/recent-briefings')).status).toBe(403);
  });

  it('refuses groups outside the feed group and the entry groups', async () => {
    expect((await call('bearer-other', '/feed/recent-briefings')).status).toBe(403);
    expect((await call('bearer-feed', '/feed/pending')).status).toBe(200);
  });
});
