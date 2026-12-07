import { describe, it, expect } from 'bun:test';

import { learningAnchorForBatch } from './anchor.js';
import type { MessageInRow } from '../../core/db/messages-in.js';

function row(id: string, kind: string): MessageInRow {
  return {
    id,
    seq: 1,
    kind,
    timestamp: '2026-07-16T00:00:00Z',
    status: 'pending',
    process_after: null,
    recurrence: null,
    series_id: null,
    tries: 0,
    trigger: 1,
    platform_id: null,
    channel_type: null,
    thread_id: null,
    content: '{}',
    turn_id: null,
    system_prompt_addendum: null,
  };
}

describe('learningAnchorForBatch', () => {
  it('anchors to the last non-task owner, not the first', () => {
    expect(learningAnchorForBatch([row('chat-1', 'chat'), row('chat-2', 'chat-sdk')])).toBe('chat-2');
  });

  it('returns undefined when every owner is task-owned', () => {
    expect(learningAnchorForBatch([row('task-1', 'task'), row('task-2', 'task')])).toBeUndefined();
  });
});
