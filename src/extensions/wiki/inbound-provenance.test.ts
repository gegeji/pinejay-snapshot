import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb } from '../../shared/db/index.js';
import { hostInboundRecord, senderFromPayload } from './inbound-provenance.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const NOW = '2026-11-16T11:30:00.000Z';

function journal(id: string, endpoint: { channel: string; platform: string; thread: string | null }, content: unknown) {
  const event = {
    channelType: endpoint.channel,
    platformId: endpoint.platform,
    threadId: endpoint.thread,
    message: { id, kind: 'chat', timestamp: NOW, content: JSON.stringify(content) },
  };
  getDb()
    .prepare(
      `INSERT INTO inbound_journal (idem_key, channel_type, platform_id, thread_id, platform_message_id, payload, status, received_at)
       VALUES (?, ?, ?, ?, ?, ?, 'committed', ?)`,
    )
    .run(
      `${endpoint.channel}:${endpoint.platform}:${endpoint.thread ?? ''}:${id}`,
      endpoint.channel,
      endpoint.platform,
      endpoint.thread,
      id,
      JSON.stringify(event),
      NOW,
    );
}

beforeEach(() => {
  initMigratedTestDb();
  const db = getDb();
  db.prepare(
    `INSERT INTO agent_groups (id, name, folder, created_at) VALUES ('soul_agent', 'Soul', 'soul_agent', ?)`,
  ).run(NOW);
  db.prepare(`INSERT INTO agent_groups (id, name, folder, created_at) VALUES ('qa', 'QA', 'qa', ?)`).run(NOW);
  db.prepare(
    `INSERT INTO messaging_groups (id, channel_type, platform_id, created_at) VALUES ('mg-general', 'telegram', 'telegram:-100', ?), ('mg-qa', 'telegram', 'telegram:-200', ?)`,
  ).run(NOW, NOW);
  db.prepare(
    `INSERT INTO logical_channels (id, name, kind, agent_group_id, created_at) VALUES ('soul', 'Soul', 'front', 'soul_agent', ?)`,
  ).run(NOW);
  db.prepare(
    `INSERT INTO logical_channel_bindings (id, logical_channel_id, channel_type, platform_id, thread_id, role, created_at)
     VALUES ('b1', 'soul', 'telegram', 'telegram:-100', 'telegram:-100', 'primary', ?), ('b2', 'soul', 'telegram', 'telegram:42', NULL, 'secondary', ?)`,
  ).run(NOW, NOW);
  db.prepare(
    `INSERT INTO sessions (id, agent_group_id, messaging_group_id, thread_id, logical_channel_id, status, container_status, created_at)
     VALUES ('sess-soul', 'soul_agent', 'mg-general', 'telegram:-100', 'soul', 'active', 'stopped', ?),
            ('sess-qa', 'qa', 'mg-qa', 'telegram:-200:7', NULL, 'active', 'stopped', ?)`,
  ).run(NOW, NOW);
});

afterEach(() => closeDb());

describe('the Host record of a basis message', () => {
  it('reads the sender, time and text the channel adapter handed over, for an endpoint of the session', () => {
    journal(
      'm1',
      { channel: 'telegram', platform: 'telegram:-100', thread: 'telegram:-100' },
      { text: '好，记吧', senderId: '8532' },
    );
    journal(
      'm2',
      { channel: 'telegram', platform: 'telegram:42', thread: null },
      { text: '私聊里同意', author: { userId: 'telegram:8532' } },
    );
    expect(hostInboundRecord('sess-soul', 'm1')).toEqual({
      senderUserId: 'telegram:8532',
      senderIsBot: false,
      receivedAt: NOW,
      text: '好，记吧',
    });
    expect(hostInboundRecord('sess-soul', 'm2')?.text).toBe('私聊里同意');
  });

  it('has no record for a message the Host never received, or one that arrived for another conversation', () => {
    journal(
      'm3',
      { channel: 'telegram', platform: 'telegram:-200', thread: 'telegram:-200:7' },
      { text: '别的话题', senderId: '8532' },
    );
    expect(hostInboundRecord('sess-soul', 'forged')).toBeNull();
    expect(hostInboundRecord('sess-soul', 'm3')).toBeNull();
    expect(hostInboundRecord('sess-qa', 'm3')?.text).toBe('别的话题');
  });

  it('marks a bot sender', () => {
    expect(
      senderFromPayload(
        'telegram',
        JSON.stringify({
          message: { content: JSON.stringify({ sender: { user_id: 'telegram:1', is_bot: true }, text: 'x' }) },
        }),
      ),
    ).toEqual({
      userId: 'telegram:1',
      isBot: true,
      text: 'x',
    });
  });
});
