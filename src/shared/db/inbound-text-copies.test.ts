import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { InboundEvent } from '../channels/adapter.js';
import { closeDb, getDb } from './connection.js';
import {
  idemKey,
  recordObserved,
  updateObservedPayload,
  claimForLiveRouting,
  markCommitted,
  pruneInboundJournal,
} from './inbound-journal.js';
import {
  inboundTextCopiesByPlatformMessageId,
  inboundTextCopyForSessionMessage,
  pruneUnwiredInboundTextCopies,
  recordInboundCopySession,
  textCopyFields,
} from './inbound-text-copies.js';
import {
  migration140CreateInboundTextCopiesFromJournal,
  migrationTextCopyFields,
} from './migrations/140-inbound-text-copies.js';
import { initMigratedTestDb } from './__tests__/migrated-test-db.js';

function event(content: Record<string, unknown>, id = 'telegram:-100:42'): InboundEvent {
  return {
    channelType: 'telegram',
    platformId: 'telegram:-100',
    threadId: null,
    message: { id, kind: 'chat-sdk', content: JSON.stringify(content), timestamp: '2026-11-20T12:00:00.000Z' },
  };
}

beforeEach(() => {
  initMigratedTestDb();
});

afterEach(() => {
  closeDb();
});

describe('the Host copy of user messages', () => {
  it('is written with the journal: text, sender and attachment names only, never the bytes', () => {
    const e = event({
      text: '示例师傅说要重刨凳面',
      sender: { user_id: 'owner-1', display_name: 'Invented' },
      attachments: [{ type: 'image', name: 'draft.png', data: 'aGVsbG8gYnl0ZXM=' }],
    });
    recordObserved(e);
    const [copy] = inboundTextCopiesByPlatformMessageId('telegram:-100:42');
    expect(copy).toMatchObject({
      idemKey: idemKey(e),
      channelType: 'telegram',
      platformId: 'telegram:-100',
      threadId: null,
      senderUserId: 'telegram:owner-1',
      text: '示例师傅说要重刨凳面',
      attachments: [{ type: 'image', name: 'draft.png' }],
    });
    const raw = getDb().prepare('SELECT * FROM inbound_text_copies').get() as Record<string, string>;
    expect(JSON.stringify(raw)).not.toContain('aGVsbG8gYnl0ZXM=');
  });

  it('does not copy a bot, keeps the first copy on redelivery and takes the upgrade of an early receipt', () => {
    recordObserved(event({ text: 'bot says', sender: { user_id: 'b', is_bot: true } }, 'm-bot'));
    expect(inboundTextCopiesByPlatformMessageId('m-bot')).toEqual([]);
    const early = event({ text: '[redacted]', sender: { user_id: 'owner-1' } }, 'm-1');
    recordObserved(early);
    recordObserved(event({ text: 'changed by a redelivery', sender: { user_id: 'owner-1' } }, 'm-1'));
    expect(inboundTextCopiesByPlatformMessageId('m-1')[0]!.text).toBe('[redacted]');
    const key = idemKey(early);
    expect(claimForLiveRouting(key, 'owner')).toBe(true);
    updateObservedPayload(event({ text: '完整的话', sender: { user_id: 'owner-1' } }, 'm-1'), 'owner');
    expect(inboundTextCopiesByPlatformMessageId('m-1')[0]!.text).toBe('完整的话');
  });

  it('outlives the journal and is found by the session row routing recorded', () => {
    const e = event({ text: '示例乙要摆摊', sender: { user_id: 'owner-1' } }, 'm-2');
    recordObserved(e);
    recordInboundCopySession(idemKey(e), { sessionId: 'sess-1', agentGroupId: 'g', sessionMessageId: 'm-2:g' });
    expect(claimForLiveRouting(idemKey(e), 'owner')).toBe(true);
    markCommitted(idemKey(e), 'owner', 'received');
    pruneInboundJournal(new Date(Date.now() + 86_400_000).toISOString());
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM inbound_journal').get()).toEqual({ n: 0 });
    expect(inboundTextCopyForSessionMessage('sess-1', 'm-2:g')?.text).toBe('示例乙要摆摊');
    expect(inboundTextCopyForSessionMessage('sess-2', 'm-2:g')).toBeNull();
  });
});

describe('migration 140', () => {
  it('copies the journal rows still there, skips bots and dead rows, and adds nothing when run again', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE inbound_journal (idem_key TEXT PRIMARY KEY, channel_type TEXT NOT NULL, platform_id TEXT NOT NULL,
      thread_id TEXT, platform_message_id TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL, received_at TEXT NOT NULL)`);
    const add = db.prepare('INSERT INTO inbound_journal VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const row = (key: string, content: Record<string, unknown>, status = 'committed') =>
      add.run(
        key,
        'telegram',
        'telegram:-100',
        null,
        key,
        JSON.stringify(event(content, key)),
        status,
        '2026-11-20T12:00:00.000Z',
      );
    row('k-1', { text: '示例丙换了木工班', sender: { user_id: 'owner-1' } });
    row('k-2', { text: 'from a bot', sender: { user_id: 'b', is_bot: true } });
    row('k-3', { text: 'dead', sender: { user_id: 'owner-1' } }, 'dead');
    row('k-4', { text: 'still routing', author: { userId: 'owner-1' } }, 'received');
    migration140CreateInboundTextCopiesFromJournal.up(db);
    migration140CreateInboundTextCopiesFromJournal.up(db);
    expect(
      db.prepare('SELECT idem_key, sender_user_id, text FROM inbound_text_copies ORDER BY idem_key').all(),
    ).toEqual([
      { idem_key: 'k-1', sender_user_id: 'telegram:owner-1', text: '示例丙换了木工班' },
      { idem_key: 'k-4', sender_user_id: 'telegram:owner-1', text: 'still routing' },
    ]);
    db.close();
  });

  it('reads a message the same way as the runtime copy', () => {
    for (const content of [
      { text: 'a', sender: { user_id: 'u' } },
      { text: 'b', sender: { userId: 'telegram:u' }, attachments: [{ kind: 'voice', fileName: 'v.ogg' }, 'junk'] },
      { text: 'c', senderId: 'u2' },
      { text: 'd', author: { userId: 'u3', isBot: true } },
      { attachments: [{ mimeType: 'image/png', filename: 'x.png' }] },
      {},
    ]) {
      expect(migrationTextCopyFields('telegram', JSON.stringify(content))).toEqual(
        textCopyFields('telegram', JSON.stringify(content)),
      );
    }
    expect(migrationTextCopyFields('telegram', 'not json')).toEqual(textCopyFields('telegram', 'not json'));
  });

  it('prunes old copies of chats nobody is wired to, and keeps quoted, wired or recent ones', () => {
    const db = getDb();
    const at = (id: string, platformId: string, receivedAt: string) => {
      const e = { ...event({ text: id, sender: { user_id: 'someone' } }, id), platformId };
      recordObserved(e);
      db.prepare('UPDATE inbound_text_copies SET received_at = ? WHERE idem_key = ?').run(receivedAt, idemKey(e));
      return e;
    };
    db.prepare(
      `INSERT INTO messaging_groups (id, channel_type, platform_id, name, is_group, unknown_sender_policy, created_at)
       VALUES ('mg-wired', 'telegram', 'telegram:wired', NULL, 0, 'strict', '2026-11-01T00:00:00.000Z'),
              ('mg-stranger', 'telegram', 'telegram:stranger', NULL, 0, 'request_approval', '2026-11-01T00:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO agent_groups (id, name, folder, created_at) VALUES ('g', 'G', 'g', '2026-11-01T00:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO messaging_group_agents (id, messaging_group_id, agent_group_id, engage_mode, sender_scope,
         ignored_message_policy, session_mode, priority, created_at)
       VALUES ('mga-1', 'mg-wired', 'g', 'pattern', 'all', 'drop', 'shared', 0, '2026-11-01T00:00:00.000Z')`,
    ).run();
    at('old-stranger', 'telegram:stranger', '2026-11-01T00:00:00.000Z');
    at('new-stranger', 'telegram:stranger', '2026-11-20T11:30:00.000Z');
    at('old-wired', 'telegram:wired', '2026-11-01T00:00:00.000Z');
    const quoted = at('old-quoted', 'telegram:stranger', '2026-11-01T00:00:00.000Z');
    recordInboundCopySession(idemKey(quoted), { sessionId: 's', agentGroupId: 'g', sessionMessageId: 'old-quoted:g' });

    expect(pruneUnwiredInboundTextCopies('2026-11-20T11:00:00.000Z')).toBe(1);
    expect(
      (db.prepare('SELECT text FROM inbound_text_copies ORDER BY text').all() as { text: string }[]).map((r) => r.text),
    ).toEqual(['new-stranger', 'old-quoted', 'old-wired']);
  });
});
