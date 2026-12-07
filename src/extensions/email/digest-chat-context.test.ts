import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

import { screenNewMailAsNormal } from './__tests__/screened-mail.js';

import type { WakeTarget } from '../../shared/contracts/host-hooks.js';
import { applyMigrations } from '../feeds/migrations/index.js';
import { deliverEmailDigest } from './delivery.js';
import { digestChatContextBlock, type DigestChatContextDeps } from './digest-chat-context.js';
import { insertEmailItems, type EmailItemInput } from './queries.js';

const CHAT = 'telegram:-100200';
const TOPIC = 'telegram:-100200:341';

function email(overrides: Partial<EmailItemInput>): EmailItemInput {
  return {
    account: 'personal',
    account_label: 'Personal',
    message_id: overrides.message_id ?? 'm',
    from_email: 'office@school.example',
    from_name: 'Graduate Office',
    subject: 'Subject',
    body: 'Body',
    received_at: '2026-11-25T08:00:00.000Z',
    fetched_at: '2026-11-25T08:01:00.000Z',
    ...overrides,
  };
}

function setup(): { db: Database.Database; deps: DigestChatContextDeps; ids: number[] } {
  const db = new Database(':memory:');
  applyMigrations(db);
  screenNewMailAsNormal(db);
  insertEmailItems(db, [
    email({ message_id: 'a', subject: 'Tuition Fee Refund Policy for <RPg> Students' }),
    email({ message_id: 'b', subject: 'Library hold', from_name: null, from_email: 'library@school.example' }),
  ]);
  const ids = (db.prepare('SELECT id FROM email_items ORDER BY id').all() as { id: number }[]).map((r) => r.id);
  const deps: DigestChatContextDeps = {
    digestChannelId: () => 'email-digest',
    sessionChannelId: (sessionId) => ({ 'sess-digest': 'email-digest', 'sess-private': 'soul' })[sessionId] ?? null,
    feedDb: () => db,
    timezone: () => 'Asia/Hong_Kong',
  };
  return { db, deps, ids };
}

async function deliverDigest(db: Database.Database, ids: number[], platformMessageId: string): Promise<void> {
  const document = {
    id: `erd-${platformMessageId}`,
    title: '邮件摘要',
    overview: '',
    items: ids.map((id, index) => ({
      id: String(id),
      ordinal: index + 1,
      title: `t${id}`,
      body: 'b',
      sourceIds: [id],
    })),
  };
  db.prepare(
    'INSERT INTO email_digest_readers(id,logical_channel_id,content_md,cards_json,created_at,document_json,source_key) VALUES(?,?,?,?,?,?,?)',
  ).run(document.id, 'email-digest', 'digest', '[]', '2026-11-25T08:05:00.000Z', JSON.stringify(document), document.id);
  await deliverEmailDigest('email-digest', 'digest', {
    readerDb: db,
    document,
    getBinding: () => ({ channel_type: 'telegram', platform_id: CHAT, thread_id: TOPIC }),
    getAdapter: () => ({ deliver: vi.fn().mockResolvedValue(platformMessageId) }),
    cacheMessage: () => {},
    recordEvent: () => {},
  });
}

function chat(text: string, reply?: { platform_message_id: string; text: string }): WakeTarget {
  return {
    messageId: 'in-1',
    kind: 'chat-sdk',
    recurrence: null,
    content: JSON.stringify({ text, ...(reply ? { reply: { status: 'resolved', sender: 'Claw', ...reply } } : {}) }),
    route: { platformId: CHAT, channelType: 'telegram', threadId: TOPIC },
    turnText: () => text,
  };
}

describe('email digest topic context', () => {
  it('lists the emails of the digest the user replied to', async () => {
    const { db, deps, ids } = setup();
    await deliverDigest(db, ids, '-100200:11934');
    const block = digestChatContextBlock(
      'soul_agent',
      'sess-digest',
      chat('这个邮件是啥', { platform_message_id: '-100200:11934', text: '邮件摘要' }),
      deps,
    )!;
    expect(block).toContain('email digest topic');
    expect(block).toContain(
      `<email id="${ids[0]}" from="Graduate Office &lt;office@school.example&gt;" received="11-25 16:00">`,
    );
    expect(block).toContain('Tuition Fee Refund Policy for &lt;RPg&gt; Students');
    expect(block).toContain(`<email id="${ids[1]}" from="library@school.example"`);
    expect(block).not.toContain('Body');
  });

  it('lists the emails of an urgent alert sent before it had a reading document', () => {
    const { db, deps, ids } = setup();
    db.prepare('UPDATE email_items SET urgent_platform_message_id = ? WHERE id = ?').run('-100200:500', ids[1]);
    const block = digestChatContextBlock(
      'soul_agent',
      'sess-digest',
      chat('?', { platform_message_id: '-100200:500', text: '紧急邮件' }),
      deps,
    )!;
    expect(block).toContain(`<email id="${ids[1]}"`);
    expect(block).not.toContain(`<email id="${ids[0]}"`);
  });

  it('tells the assistant to search when the message replies to no digest', async () => {
    const { db, deps, ids } = setup();
    await deliverDigest(db, ids, '-100200:11934');
    for (const target of [
      chat('Tuition Fee Refund Policy 这个邮件是啥'),
      chat('那第二条呢', { platform_message_id: '-100200:12000', text: 'an earlier answer' }),
    ]) {
      const block = digestChatContextBlock('soul_agent', 'sess-digest', target, deps)!;
      expect(block).toContain('does not reply to a digest message');
      expect(block).toContain('search_email');
      expect(block).not.toContain('<email ');
    }
  });

  it('adds nothing outside the digest topic conversation or for the digest writer', async () => {
    const { db, deps, ids } = setup();
    await deliverDigest(db, ids, '-100200:11934');
    const reply = chat('?', { platform_message_id: '-100200:11934', text: '邮件摘要' });
    expect(digestChatContextBlock('soul_agent', 'sess-private', reply, deps)).toBeNull();
    expect(digestChatContextBlock('feed_intel', 'sess-digest', reply, deps)).toBeNull();
    expect(digestChatContextBlock('soul_agent', 'sess-digest', { ...reply, kind: 'task' }, deps)).toBeNull();
    expect(digestChatContextBlock('soul_agent', 'sess-digest', null, deps)).toBeNull();
    expect(
      digestChatContextBlock('soul_agent', 'sess-digest', reply, { ...deps, digestChannelId: () => null }),
    ).toBeNull();
  });
});
