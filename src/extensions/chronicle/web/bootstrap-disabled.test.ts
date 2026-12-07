import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, getDb } from '../../../shared/db/connection.js';
import { getAgentGroup } from '../../../shared/db/agent-groups.js';
import {
  getMessagingGroupAgentByPair,
  getMessagingGroupByPlatform,
  getMessagingGroupAgents,
} from '../../../shared/db/messaging-groups.js';
import { chronicleHostExtension } from '../extension.js';
import {
  CHRONICLE_WEB_AGENT_ID,
  CHRONICLE_WEB_PLATFORM_ID,
  bootstrapChronicleWeb,
  markChronicleWebDisabled,
} from './bootstrap.js';
import { initMigratedTestDb } from '../../../shared/db/__tests__/migrated-test-db.js';

const agent = { initGroupFolder: vi.fn() };

function count(table: string): number {
  return (getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

beforeEach(() => {
  initMigratedTestDb();
});
afterEach(() => closeDb());

describe('a disabled Chronicle web panel', () => {
  it('declares the marking step the Host runs when the extension is disabled', () => {
    expect(chronicleHostExtension.whenDisabled).toBe(markChronicleWebDisabled);
  });

  it('does nothing when the panel was never seeded', () => {
    expect(() => markChronicleWebDisabled()).not.toThrow();
    expect(getAgentGroup(CHRONICLE_WEB_AGENT_ID)).toBeUndefined();
  });

  it('keeps the group, channel and wiring, and marks them', () => {
    bootstrapChronicleWeb(agent);
    const before = {
      groups: count('agent_groups'),
      channels: count('messaging_groups'),
      wirings: count('messaging_group_agents'),
    };

    markChronicleWebDisabled();

    expect({
      groups: count('agent_groups'),
      channels: count('messaging_groups'),
      wirings: count('messaging_group_agents'),
    }).toEqual(before);
    const channel = getMessagingGroupByPlatform('web', CHRONICLE_WEB_PLATFORM_ID)!;
    expect(channel.disabled_at).toBeTruthy();
    expect(getAgentGroup(CHRONICLE_WEB_AGENT_ID)?.archived_at).toBeTruthy();
    expect(getMessagingGroupAgentByPair(channel.id, CHRONICLE_WEB_AGENT_ID)).toBeDefined();
  });

  it('marks once: a second disabled start keeps the first timestamps', () => {
    bootstrapChronicleWeb(agent);
    markChronicleWebDisabled();
    const first = {
      channel: getMessagingGroupByPlatform('web', CHRONICLE_WEB_PLATFORM_ID)!.disabled_at,
      group: getAgentGroup(CHRONICLE_WEB_AGENT_ID)!.archived_at,
    };

    markChronicleWebDisabled();

    expect(getMessagingGroupByPlatform('web', CHRONICLE_WEB_PLATFORM_ID)!.disabled_at).toBe(first.channel);
    expect(getAgentGroup(CHRONICLE_WEB_AGENT_ID)!.archived_at).toBe(first.group);
  });

  it('restores the same rows when Chronicle is enabled again', () => {
    bootstrapChronicleWeb(agent);
    const channelId = getMessagingGroupByPlatform('web', CHRONICLE_WEB_PLATFORM_ID)!.id;
    const wiringId = getMessagingGroupAgents(channelId)[0].id;
    markChronicleWebDisabled();

    bootstrapChronicleWeb(agent);

    const channel = getMessagingGroupByPlatform('web', CHRONICLE_WEB_PLATFORM_ID)!;
    expect(channel.id).toBe(channelId);
    expect(channel.disabled_at ?? null).toBeNull();
    expect(getAgentGroup(CHRONICLE_WEB_AGENT_ID)?.archived_at ?? null).toBeNull();
    expect(getMessagingGroupAgents(channelId).map((wiring) => wiring.id)).toEqual([wiringId]);
    expect(count('agent_groups')).toBe(1);
    expect(count('messaging_groups')).toBe(1);
  });

  it('leaves an archive made while Chronicle was enabled alone', () => {
    bootstrapChronicleWeb(agent);
    getDb()
      .prepare('UPDATE agent_groups SET archived_at = ? WHERE id = ?')
      .run('2026-01-01T00:00:00.000Z', CHRONICLE_WEB_AGENT_ID);

    bootstrapChronicleWeb(agent);

    expect(getAgentGroup(CHRONICLE_WEB_AGENT_ID)?.archived_at).toBe('2026-01-01T00:00:00.000Z');
  });
});
