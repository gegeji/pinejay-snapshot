import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';

import { enqueueChronicleCommand } from './chronicle-enqueue.js';
import { initTestSessionDb, getOutboundDb, closeSessionDb } from '../../core/db/connection.js';

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

describe('enqueueChronicleCommand', () => {
  it('writes a messages_out row with kind=chronicle_command and serialized payload', () => {
    const msgId = enqueueChronicleCommand({
      op: 'add-fragment',
      argv: ['hello world', 'msg-src-1'],
      actor: '编纂官',
    });
    expect(msgId).toMatch(/^[0-9a-f-]{36}$/);

    const row = getOutboundDb()
      .prepare('SELECT id, kind, content, platform_id, channel_type, thread_id FROM messages_out WHERE id = ?')
      .get(msgId) as
      | {
          id: string;
          kind: string;
          content: string;
          platform_id: string | null;
          channel_type: string | null;
          thread_id: string | null;
        }
      | undefined;
    expect(row).toBeDefined();
    expect(row!.kind).toBe('chronicle_command');
    expect(row!.platform_id).toBeNull();
    expect(row!.channel_type).toBeNull();
    expect(row!.thread_id).toBeNull();
    const decoded = JSON.parse(row!.content) as { op: string; argv: string[]; actor: string };
    expect(decoded.op).toBe('add-fragment');
    expect(decoded.argv).toEqual(['hello world', 'msg-src-1']);
    expect(decoded.actor).toBe('编纂官');
  });

  it('assigns disjoint odd seq numbers (container side) across multiple writes', () => {
    const id1 = enqueueChronicleCommand({ op: 'add-fragment', argv: ['a'], actor: 't' });
    const id2 = enqueueChronicleCommand({ op: 'add-fragment', argv: ['b'], actor: 't' });
    const seqs = getOutboundDb()
      .prepare('SELECT id, seq FROM messages_out WHERE id IN (?, ?) ORDER BY seq')
      .all(id1, id2) as Array<{ id: string; seq: number }>;
    expect(seqs).toHaveLength(2);
    for (const s of seqs) expect(s.seq % 2).toBe(1);
    expect(seqs[1].seq).toBeGreaterThan(seqs[0].seq);
  });
});
