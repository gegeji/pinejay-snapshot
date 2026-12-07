import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeSessionDb, getInboundDb, initTestSessionDb } from './db/connection.js';
import { buildSystemPromptAddendum } from './destinations.js';

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

function seedDestination(name: string, displayName: string, channelType: string, platformId: string): void {
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES (?, ?, 'channel', ?, ?, NULL)`,
    )
    .run(name, displayName, channelType, platformId);
}

describe('buildSystemPromptAddendum — multi-destination routing guidance', () => {
  it('includes default-routing nudge when there are >1 destinations', () => {
    seedDestination('casa', 'Casa', 'whatsapp', 'group-1@g.us');
    seedDestination('whatsapp-mg-17780', 'whatsapp-mg-17780', 'whatsapp', 'phone-2@s.whatsapp.net');

    const prompt = buildSystemPromptAddendum('Casa');

    expect(prompt).toContain('default to addressing the destination it came `from`');
    expect(prompt).toContain('from="name"');
    expect(prompt).toContain('`casa`');
    expect(prompt).toContain('`whatsapp-mg-17780`');
  });

  it('omits the default-routing nudge for a single destination (short-circuited)', () => {
    seedDestination('casa', 'Casa', 'whatsapp', 'group-1@g.us');

    const prompt = buildSystemPromptAddendum('Casa');

    expect(prompt).toContain('no special wrapping needed');
    expect(prompt).not.toContain('default to addressing');
  });

  it('handles the no-destination case without crashing', () => {
    const prompt = buildSystemPromptAddendum('Casa');

    expect(prompt).toContain('no configured destinations');
    expect(prompt).not.toContain('default to addressing');
  });
});

describe('buildSystemPromptAddendum — zero destinations with session routing (2026-07-13)', () => {
  function seedSessionRouting(channelType: string, platformId: string, threadId: string | null): void {
    getInboundDb()
      .prepare(`INSERT INTO session_routing (id, channel_type, platform_id, thread_id) VALUES (1, ?, ?, ?)`)
      .run(channelType, platformId, threadId);
  }

  it('states the session-bound plain-text contract instead of "cannot send"', () => {
    seedSessionRouting('telegram', 'telegram:-100394', 'telegram:-100394:5029');

    const prompt = buildSystemPromptAddendum('QA');

    expect(prompt).toContain('conversation this session is bound to');
    expect(prompt).toContain('no special wrapping needed');
    expect(prompt).not.toContain('You cannot send messages');
    expect(prompt).not.toContain('<message to=');
  });

  it('keeps the "cannot send" copy when session_routing is also absent (internal-only agent)', () => {
    const prompt = buildSystemPromptAddendum('QA');

    expect(prompt).toContain('no configured destinations');
    expect(prompt).toContain('You cannot send messages');
  });
});
