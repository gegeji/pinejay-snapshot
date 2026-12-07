import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../shared/db/agent-groups.js', () => ({
  createAgentGroup: vi.fn(),
  getAgentGroup: vi.fn(() => undefined),
}));
vi.mock('../../../shared/db/messaging-groups.js', () => ({
  createMessagingGroup: vi.fn(),
  createMessagingGroupAgent: vi.fn(),
  getMessagingGroupByPlatform: vi.fn(() => undefined),
  getMessagingGroupAgentByPair: vi.fn(() => undefined),
}));

import { createAgentGroup, getAgentGroup } from '../../../shared/db/agent-groups.js';
import {
  createMessagingGroup,
  createMessagingGroupAgent,
  getMessagingGroupAgentByPair,
  getMessagingGroupByPlatform,
} from '../../../shared/db/messaging-groups.js';

const initGroupFilesystem = vi.fn();
const agent = { initGroupFolder: initGroupFilesystem };
import { CHRONICLE_WEB_AGENT_ID, CHRONICLE_WEB_PLATFORM_ID, bootstrapChronicleWeb } from './bootstrap.js';

afterEach(() => vi.clearAllMocks());

describe('bootstrapChronicleWeb', () => {
  it('seeds the agent group, filesystem, messaging group (public policy) and read-all wiring', () => {
    bootstrapChronicleWeb(agent);

    expect(createAgentGroup).toHaveBeenCalledWith(expect.objectContaining({ id: CHRONICLE_WEB_AGENT_ID }));
    expect(initGroupFilesystem).toHaveBeenCalled();

    const mg = (createMessagingGroup as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(mg).toMatchObject({
      channel_type: 'web',
      platform_id: CHRONICLE_WEB_PLATFORM_ID,
      is_group: 0,
      unknown_sender_policy: 'public',
    });

    const wiring = (createMessagingGroupAgent as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(wiring).toMatchObject({
      agent_group_id: CHRONICLE_WEB_AGENT_ID,
      engage_mode: 'pattern',
      engage_pattern: '.',
      session_mode: 'per-thread',
      sender_scope: 'all',
    });
  });

  it('is idempotent: existing agent group + messaging group + wiring are not recreated', () => {
    (getAgentGroup as ReturnType<typeof vi.fn>).mockReturnValueOnce({ id: CHRONICLE_WEB_AGENT_ID });
    (getMessagingGroupByPlatform as ReturnType<typeof vi.fn>).mockReturnValue({ id: 'mg-existing' });
    (getMessagingGroupAgentByPair as ReturnType<typeof vi.fn>).mockReturnValue({ id: 'mga-existing' });
    bootstrapChronicleWeb(agent);
    expect(createAgentGroup).not.toHaveBeenCalled();
    expect(createMessagingGroup).not.toHaveBeenCalled();
    expect(createMessagingGroupAgent).not.toHaveBeenCalled();
  });
});
