import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type { MessageInRow } from '../../core/db/messages-in.js';
import { closeSessionDb, getOutboundDb, initTestSessionDb } from '../../core/db/connection.js';
import { ingestChronicleMessages } from './auto-ingest.js';

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

function message(id: string, text: string): MessageInRow {
  return {
    id,
    seq: 8,
    kind: 'chat-sdk',
    timestamp: '2026-05-01T15:28:11.000Z',
    status: 'pending',
    process_after: null,
    recurrence: null,
    series_id: null,
    tries: 0,
    trigger: 1,
    platform_id: 'telegram:-1000000000001',
    channel_type: 'telegram',
    thread_id: 'telegram:-1000000000001:9',
    content: JSON.stringify({ text, sender: 'Wen Xia' }),
    turn_id: null,
    system_prompt_addendum: null,
  };
}

function messageWithContent(id: string, content: object): MessageInRow {
  return {
    ...message(id, ''),
    content: JSON.stringify(content),
  };
}

interface EnqueuedRow {
  id: string;
  kind: string;
  content: string;
}

function fetchEnqueued(): EnqueuedRow[] {
  return getOutboundDb().prepare(`SELECT id, kind, content FROM messages_out ORDER BY seq ASC`).all() as EnqueuedRow[];
}

describe('chronicle auto-ingest (enqueue path)', () => {
  it('enqueues a chronicle_command row per chat message before the provider sees them', () => {
    const result = ingestChronicleMessages([message('telegram-msg-49:chronicle_agent', '今天落地槟城。')], {
      agentGroupId: 'chronicle_agent',
      actor: '对话官',
      timezone: 'Asia/Shanghai',
    });

    expect(result).toEqual({ enqueued: 1, skipped: 0 });

    const rows = fetchEnqueued();
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('chronicle_command');

    const payload = JSON.parse(rows[0].content) as { op: string; argv: string[]; actor: string };
    expect(payload.op).toBe('add-fragment-if-new');
    expect(payload.actor).toBe('对话官');
    expect(payload.argv[0]).toBe('今天落地槟城。');
    expect(payload.argv[1]).toBe(JSON.stringify(['telegram-msg-49:chronicle_agent']));
    expect(payload.argv[2]).toBe('2026-05-01');
    expect(payload.argv[3]).toBe('self');
  });

  it('enqueues add-fragment-if-new — host-side dedup preserves the runner invariant on retry', () => {
    const msg = message('telegram-msg-49:chronicle_agent', '今天落地槟城。');

    const first = ingestChronicleMessages([msg], { agentGroupId: 'chronicle_agent' });
    const second = ingestChronicleMessages([msg], { agentGroupId: 'chronicle_agent' });

    expect(first).toEqual({ enqueued: 1, skipped: 0 });
    expect(second).toEqual({ enqueued: 1, skipped: 0 });

    const rows = fetchEnqueued();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const payload = JSON.parse(row.content) as { op: string };
      expect(payload.op).toBe('add-fragment-if-new');
    }
  });

  it('archives attachment markers when a chat message includes an image', () => {
    ingestChronicleMessages(
      [
        messageWithContent('telegram-msg-50:chronicle_agent', {
          text: '这里的 kongsi 是什么',
          attachments: [{ type: 'image', localPath: 'inbox/telegram-msg-50/photo.jpg', width: 590, height: 1280 }],
        }),
      ],
      { agentGroupId: 'chronicle_agent' },
    );

    const rows = fetchEnqueued();
    expect(rows).toHaveLength(1);
    const payload = JSON.parse(rows[0].content) as { argv: string[] };
    expect(payload.argv[0]).toContain('这里的 kongsi 是什么');
    expect(payload.argv[0]).toContain('[image: /workspace/inbox/telegram-msg-50/photo.jpg');
    expect(payload.argv[0]).toContain('590x1280');
  });

  it('archives attachment-only image messages instead of skipping them', () => {
    ingestChronicleMessages(
      [
        messageWithContent('telegram-msg-51:chronicle_agent', {
          text: '',
          attachments: [{ type: 'image', width: 590, height: 1280 }],
        }),
      ],
      { agentGroupId: 'chronicle_agent' },
    );

    const rows = fetchEnqueued();
    expect(rows).toHaveLength(1);
    const payload = JSON.parse(rows[0].content) as { argv: string[] };
    expect(payload.argv[0]).toBe('[image: attachment 590x1280]');
  });

  it('does nothing for non-chronicle agents and slash commands', () => {
    const nonChronicle = ingestChronicleMessages([message('m1', 'hello')], { agentGroupId: 'qa_agent' });
    const slash = ingestChronicleMessages([message('m2', '/clear')], { agentGroupId: 'chronicle_agent' });

    expect(nonChronicle).toEqual({ enqueued: 0, skipped: 0 });
    expect(slash).toEqual({ enqueued: 0, skipped: 1 });

    expect(fetchEnqueued()).toHaveLength(0);
  });
});
