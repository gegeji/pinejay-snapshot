import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { INBOUND_SCHEMA, OUTBOUND_SCHEMA } from '../shared/db/schema.js';
import { closeDb } from '../shared/db/index.js';
import { getRuntimeEvents } from '../shared/db/runtime-events.js';
import { observeBlockedChatByTask } from './host-sweep.js';
import { initMigratedTestDb } from '../shared/db/__tests__/migrated-test-db.js';

const NOW = Date.parse('2026-09-09T10:00:00.000Z');
let inbound: Database.Database;
let outbound: Database.Database;
const session = { id: 'blocked-chat-test', agent_group_id: 'qa_group' };

function addInbound(id: string, kind: 'task' | 'chat', at: number, seq: number): void {
  inbound
    .prepare('INSERT INTO messages_in (id,seq,kind,timestamp,status,trigger,content) VALUES (?,?,?,?,?,?,?)')
    .run(id, seq, kind, new Date(at).toISOString(), 'pending', 1, id);
}
function claim(id: string): void {
  outbound
    .prepare('INSERT INTO processing_ack (message_id,status,status_changed) VALUES (?,?,?)')
    .run(id, 'processing', new Date(NOW - 1_000).toISOString());
}
function events() {
  return getRuntimeEvents({
    sessionId: session.id,
    kinds: ['session.chat-blocked-by-task', 'session.chat-block-cleared'],
    limit: 20,
  });
}

beforeEach(() => {
  initMigratedTestDb();
  inbound = new Database(':memory:');
  outbound = new Database(':memory:');
  inbound.exec(INBOUND_SCHEMA);
  outbound.exec(OUTBOUND_SCHEMA);
});
afterEach(() => {
  inbound.close();
  outbound.close();
  closeDb();
});

describe('observeBlockedChatByTask', () => {
  it('upgrades once at ten minutes and retains error severity in later observations', () => {
    addInbound('task', 'task', NOW - 140_000, 1);
    claim('task');
    addInbound('chat', 'chat', NOW - 120_000, 2);
    observeBlockedChatByTask(inbound, outbound, session, true, NOW);
    observeBlockedChatByTask(inbound, outbound, session, true, NOW + 479_999);
    expect(events()[0].severity).toBe('info');
    observeBlockedChatByTask(inbound, outbound, session, true, NOW + 480_000);
    expect(events()[0].severity).toBe('error');
    observeBlockedChatByTask(inbound, outbound, session, true, NOW + 540_000);
    expect(events()[0].severity).toBe('info');
    expect(JSON.parse(events()[0].detail_json).blockingLevel).toBe('error');
    expect(events().filter((event) => JSON.parse(event.detail_json).phase === 'upgrade')).toHaveLength(1);
    expect(new Set(events().map((event) => JSON.parse(event.detail_json).episodeStartedAt)).size).toBe(1);
  });

  it('immediately reports an error when first observed after ten minutes', () => {
    addInbound('task', 'task', NOW - 700_000, 1);
    claim('task');
    addInbound('chat', 'chat', NOW - 600_000, 2);
    observeBlockedChatByTask(inbound, outbound, session, true, NOW);
    expect(events()[0].severity).toBe('error');
    expect(JSON.parse(events()[0].detail_json).phase).toBe('initial');
  });

  it('does not report at 119999ms and reports at 120000ms once', () => {
    addInbound('task', 'task', NOW - 130_000, 1);
    claim('task');
    addInbound('chat', 'chat', NOW - 119_999, 2);
    observeBlockedChatByTask(inbound, outbound, session, true, NOW);
    expect(events()).toHaveLength(0);
    observeBlockedChatByTask(inbound, outbound, session, true, NOW + 1);
    expect(events().filter((e) => e.kind === 'session.chat-blocked-by-task')).toHaveLength(1);
  });

  it('persists dedup across repeated reads and clears only after task end plus empty queue', () => {
    addInbound('task', 'task', NOW - 130_000, 1);
    claim('task');
    addInbound('chat', 'chat', NOW - 130_000, 2);
    observeBlockedChatByTask(inbound, outbound, session, true, NOW);
    observeBlockedChatByTask(inbound, outbound, session, true, NOW + 10_000);
    expect(events().filter((e) => e.kind === 'session.chat-blocked-by-task')).toHaveLength(1);
    outbound.prepare('DELETE FROM processing_ack').run();
    observeBlockedChatByTask(inbound, outbound, session, false, NOW + 20_000);
    expect(events().filter((e) => e.kind === 'session.chat-block-cleared')).toHaveLength(0);
    inbound.prepare("UPDATE messages_in SET status='completed' WHERE id='chat'").run();
    observeBlockedChatByTask(inbound, outbound, session, false, NOW + 20_001);
    expect(events().at(0)?.kind).toBe('session.chat-block-cleared');
  });

  it('clears when the oldest queued chat has a delivered reply and never reports for a dead container', () => {
    addInbound('task', 'task', NOW - 130_000, 1);
    claim('task');
    addInbound('chat', 'chat', NOW - 130_000, 2);
    observeBlockedChatByTask(inbound, outbound, session, true, NOW);
    outbound
      .prepare('INSERT INTO messages_out (id,in_reply_to,kind,content,timestamp) VALUES (?,?,?,?,?)')
      .run('reply', 'chat', 'chat', 'ok', new Date(NOW).toISOString());
    inbound
      .prepare('INSERT INTO delivered (message_out_id,status,delivered_at) VALUES (?,?,?)')
      .run('reply', 'delivered', new Date(NOW).toISOString());
    observeBlockedChatByTask(inbound, outbound, session, true, NOW + 1);
    expect(events().at(0)?.kind).toBe('session.chat-block-cleared');
    addInbound('task2', 'task', NOW - 130_000, 3);
    claim('task2');
    addInbound('chat2', 'chat', NOW - 130_000, 4);
    observeBlockedChatByTask(inbound, outbound, { ...session, id: 'dead' }, false, NOW + 2);
    expect(getRuntimeEvents({ sessionId: 'dead', kinds: ['session.chat-blocked-by-task'], limit: 5 })).toHaveLength(0);
  });
});
