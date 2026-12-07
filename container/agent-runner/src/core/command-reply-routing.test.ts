import { describe, it, expect } from 'bun:test';

import { _testOnly_commandReplyRouting } from './command-reply-routing.js';
import type { MessageInRow } from './db/messages-in.js';

describe('command acknowledgements are addressed per message, not per batch', () => {
  function commandRow(id: string, threadId: string | null, platformId: string): MessageInRow {
    return {
      id,
      seq: 1,
      kind: 'chat',
      timestamp: '2026-07-26T00:00:00Z',
      status: 'pending',
      process_after: null,
      recurrence: null,
      series_id: null,
      tries: 0,
      trigger: 0,
      platform_id: platformId,
      channel_type: 'telegram',
      thread_id: threadId,
      content: JSON.stringify({ text: '/clear' }),
      turn_id: null,
      system_prompt_addendum: null,
    };
  }

  const batchOwner = {
    platformId: 'telegram:-100BBB',
    channelType: 'telegram',
    threadId: 'telegram:-100BBB:9',
    inReplyTo: 'wake-b',
  };

  it('uses the command row own conversation, not the row that woke the turn', () => {
    expect(
      _testOnly_commandReplyRouting(commandRow('cmd-a', 'telegram:-100AAA:3', 'telegram:-100AAA'), batchOwner),
    ).toEqual({
      platformId: 'telegram:-100AAA',
      channelType: 'telegram',
      threadId: 'telegram:-100AAA:3',
      inReplyTo: 'cmd-a',
    });
  });

  it('keeps a null thread as the channel root rather than borrowing the owner thread', () => {
    expect(_testOnly_commandReplyRouting(commandRow('cmd-root', null, 'telegram:-100AAA'), batchOwner)).toEqual({
      platformId: 'telegram:-100AAA',
      channelType: 'telegram',
      threadId: null,
      inReplyTo: 'cmd-root',
    });
  });

  it('falls back to the batch owner routing for a row that carries none', () => {
    const hostGenerated = {
      ...commandRow('cmd-null', null, 'telegram:-100AAA'),
      platform_id: null,
      channel_type: null,
    };
    expect(_testOnly_commandReplyRouting(hostGenerated, batchOwner)).toEqual({
      platformId: 'telegram:-100BBB',
      channelType: 'telegram',
      threadId: 'telegram:-100BBB:9',
      inReplyTo: 'cmd-null',
    });
  });
});
