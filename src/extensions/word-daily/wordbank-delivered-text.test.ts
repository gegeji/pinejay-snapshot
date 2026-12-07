import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureSchema } from '../../shared/db/session-db.js';

const fixture = vi.hoisted(() => ({
  root: '',
  cache: new Map<string, { direction: 'inbound' | 'outbound'; text: string | null }>(),
  served: new Set<string>(),
}));

vi.mock('../../core/session/session-manager.js', async () => {
  const nodePath = await import('node:path');
  return { sessionDir: (group: string, session: string) => nodePath.join(fixture.root, group, session) };
});
vi.mock('../../shared/db/sessions.js', () => ({
  getSession: (id: string) => (id === 'sess-1' ? { id, messaging_group_id: 'mg-1', thread_id: null } : undefined),
}));
vi.mock('../wiki/inbound-provenance.js', () => ({
  endpointServesSession: (_session: unknown, row: { platform_id: string }) => fixture.served.has(row.platform_id),
}));
vi.mock('../../shared/db/message-cache.js', () => ({
  getCachedMessage: (key: { platform_id: string; platform_message_id: string }) => {
    const hit = fixture.cache.get(`${key.platform_id}/${key.platform_message_id}`);
    return hit ? { ...key, sender: 'Claw', timestamp: '2026-11-16T11:01:00.000Z', ...hit } : null;
  },
}));

import { hostDeliveredText } from './wordbank-delivered-text.js';

const location = { agentGroupId: 'qa_book_x', sessionId: 'sess-1' };

function receipt(messageOutId: string, platformMessageId: string, platformId = 'chat-1', status = 'delivered') {
  const db = new Database(path.join(fixture.root, 'qa_book_x', 'sess-1', 'inbound.db'));
  db.prepare(
    `INSERT INTO delivered (message_out_id, platform_message_id, channel_type, platform_id, thread_id, status, delivered_at)
     VALUES (?, ?, 'telegram', ?, NULL, ?, '2026-11-16T11:01:00.000Z')`,
  ).run(messageOutId, platformMessageId, platformId, status);
  db.close();
}

beforeEach(() => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'wordbank-delivered-'));
  fs.mkdirSync(path.join(fixture.root, 'qa_book_x', 'sess-1'), { recursive: true });
  ensureSchema(path.join(fixture.root, 'qa_book_x', 'sess-1', 'inbound.db'), 'inbound');
  fixture.cache.clear();
  fixture.served = new Set(['chat-1']);
});

afterEach(() => {
  fs.rmSync(fixture.root, { recursive: true, force: true });
});

describe('the delivered text of a reply', () => {
  it('comes from the central reply cache the delivery receipt points at', () => {
    receipt('out-1', 'p-100');
    fixture.cache.set('chat-1/p-100', { direction: 'outbound', text: 'Invented delivered reply.' });
    expect(hostDeliveredText(location, 'out-1')).toBe('Invented delivered reply.');
  });

  it('is missing without a delivered receipt, a cached outbound row, or an endpoint of this session', () => {
    expect(hostDeliveredText(location, 'out-none')).toBeNull();

    receipt('out-2', 'p-200', 'chat-1', 'failed');
    fixture.cache.set('chat-1/p-200', { direction: 'outbound', text: 'Never accepted.' });
    expect(hostDeliveredText(location, 'out-2')).toBeNull();

    receipt('out-3', 'p-300');
    fixture.cache.set('chat-1/p-300', { direction: 'inbound', text: 'A user message.' });
    expect(hostDeliveredText(location, 'out-3')).toBeNull();

    receipt('out-4', 'p-400', 'chat-other');
    fixture.cache.set('chat-other/p-400', { direction: 'outbound', text: 'Another chat.' });
    expect(hostDeliveredText(location, 'out-4')).toBeNull();
  });
});
