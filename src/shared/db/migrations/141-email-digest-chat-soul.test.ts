import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createAgentGroup } from '../agent-groups.js';
import { closeDb, getDb, initTestDb, runMigrations } from '../index.js';
import { createLogicalChannel, getLogicalChannel } from '../logical-channels.js';
import { createSession, getSession } from '../sessions.js';
import { migration141HandEmailDigestChannelToSoul } from './141-email-digest-chat-soul.js';

const now = '2026-11-25T00:00:00.000Z';

function group(id: string): void {
  createAgentGroup({ id, name: id, folder: id, created_at: now });
}

function channel(id: string, owner: string): void {
  createLogicalChannel({ id, name: id, kind: 'front', agent_group_id: owner, created_at: now });
}

function session(id: string, owner: string, logicalChannelId: string | null): void {
  createSession({
    id,
    agent_group_id: owner,
    messaging_group_id: null,
    thread_id: null,
    logical_channel_id: logicalChannelId,
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: now,
  });
}

beforeEach(() => {
  initTestDb();
  runMigrations(getDb());
  group('feed_intel');
});

afterEach(() => {
  closeDb();
});

describe('migration 141: email-digest-chat-soul', () => {
  it('hands the digest channel from the digest writer to Soul and leaves its other channels', () => {
    group('soul_agent');
    channel('email-digest', 'feed_intel');
    channel('feed', 'feed_intel');
    session('old-digest-chat', 'feed_intel', 'email-digest');
    session('feed-chat', 'feed_intel', 'feed');
    session('backend', 'feed_intel', null);
    migration141HandEmailDigestChannelToSoul.up(getDb());
    expect(getLogicalChannel('email-digest')?.agent_group_id).toBe('soul_agent');
    expect(getLogicalChannel('feed')?.agent_group_id).toBe('feed_intel');
    expect(getSession('old-digest-chat')?.status).toBe('closed');
    expect(getSession('feed-chat')?.status).toBe('active');
    expect(getSession('backend')?.status).toBe('active');
    expect(() => migration141HandEmailDigestChannelToSoul.up(getDb())).not.toThrow();
    expect(getLogicalChannel('email-digest')?.agent_group_id).toBe('soul_agent');
  });

  it('leaves a digest channel the install gave to another group', () => {
    group('soul_agent');
    group('other');
    channel('email-digest', 'other');
    session('old-digest-chat', 'feed_intel', 'email-digest');
    migration141HandEmailDigestChannelToSoul.up(getDb());
    expect(getLogicalChannel('email-digest')?.agent_group_id).toBe('other');
    expect(getSession('old-digest-chat')?.status).toBe('active');
  });

  it('changes nothing in an install without Soul', () => {
    channel('email-digest', 'feed_intel');
    migration141HandEmailDigestChannelToSoul.up(getDb());
    expect(getLogicalChannel('email-digest')?.agent_group_id).toBe('feed_intel');
  });

  it('does nothing when there is no digest channel', () => {
    group('soul_agent');
    expect(() => migration141HandEmailDigestChannelToSoul.up(getDb())).not.toThrow();
    expect(getLogicalChannel('email-digest')).toBeUndefined();
  });
});
