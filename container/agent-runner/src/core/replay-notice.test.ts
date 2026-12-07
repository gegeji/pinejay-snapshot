import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { initTestSessionDb, closeSessionDb } from './db/connection.js';
import { writeMessageOut } from './db/messages-out.js';
import type { MessageInRow } from './db/messages-in.js';
import { buildReplayNotice } from './replay-notice.js';

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

function row(id: string, tries: number): MessageInRow {
  return { id, tries } as MessageInRow;
}

describe('buildReplayNotice', () => {
  it('is empty for a first attempt', () => {
    expect(buildReplayNotice([row('in-1', 0), row('in-2', 0)])).toBe('');
  });

  it('names the attempt and lists the crashed incarnation’s outbound texts', () => {
    writeMessageOut({
      id: 'msg-prior',
      kind: 'chat',
      in_reply_to: 'in-1',
      content: JSON.stringify({ text: '我已经回复过一半了' }),
      platform_id: 'telegram:-100',
      channel_type: 'telegram',
      thread_id: null,
      deliver_after: null,
      recurrence: null,
    });

    const notice = buildReplayNotice([row('in-1', 2)]);
    expect(notice).toContain('<replay_notice>');
    expect(notice).toContain('attempt 3');
    expect(notice).toContain('我已经回复过一半了');
  });

  it('still renders the retry warning when the crashed attempt wrote nothing', () => {
    const notice = buildReplayNotice([row('in-1', 1)]);
    expect(notice).toContain('attempt 2');
    expect(notice).not.toContain('already wrote');
  });
});
