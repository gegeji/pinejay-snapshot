import { describe, expect, it } from 'vitest';

import type { TranscriptItem } from './transcript.js';
import { bindTraceToTurns } from './turn-trace.js';

function item(partial: Partial<TranscriptItem> & Pick<TranscriptItem, 'kind'>): TranscriptItem {
  return { timestamp: null, ...partial } as TranscriptItem;
}

function taskTurn(turnId: string, at: string, summary: string): TranscriptItem[] {
  return [
    item({
      kind: 'other',
      providerTurnId: turnId,
      timestamp: at,
      semantic: { type: 'turn_started' } as TranscriptItem['semantic'],
    }),
    item({
      kind: 'user_message',
      providerTurnId: turnId,
      timestamp: at,
      text: '<context timezone="Asia/Shanghai" />\n[SCHEDULED TASK]\nLocal due time: synthetic\n\nInstructions:\nCheck the synthetic queue.',
    }),
    item({ kind: 'agent_message', providerTurnId: turnId, timestamp: at, text: summary }),
  ];
}

describe('bindTraceToTurns with scheduled task prompts', () => {
  it('binds each task prompt to the latest task row due before it', () => {
    const rows = [
      { id: 'task-08', seq: 2, taskDueMs: Date.parse('2026-10-01T08:00:00.000Z') },
      { id: 'task-10', seq: 4, taskDueMs: Date.parse('2026-10-01T10:00:00.000Z') },
    ];
    const items = [
      ...taskTurn('turn-a', '2026-10-01T08:00:04.000Z', 'First run summary.'),
      ...taskTurn('turn-b', '2026-10-01T10:00:03.000Z', 'Second run summary.'),
    ];
    const binding = bindTraceToTurns(rows, items);
    expect(binding.byInbound.get('task-08')).toEqual([0, 1, 2]);
    expect(binding.byInbound.get('task-10')).toEqual([3, 4, 5]);
    expect(binding.unbound).toEqual([]);
  });

  it('leaves a task prompt unbound when its row is not on the page or another turn holds it', () => {
    const rows = [{ id: 'task-10', seq: 4, taskDueMs: Date.parse('2026-10-01T10:00:00.000Z') }];
    const items = [
      ...taskTurn('turn-old', '2026-10-01T08:00:04.000Z', 'Older run.'),
      ...taskTurn('turn-b', '2026-10-01T10:00:03.000Z', 'This run.'),
      ...taskTurn('turn-c', '2026-10-01T10:30:00.000Z', 'Unexpected run.'),
    ];
    const binding = bindTraceToTurns(rows, items);
    expect(binding.byInbound.get('task-10')).toEqual([3, 4, 5]);
    expect(binding.unbound).toEqual([0, 1, 2, 6, 7, 8]);
  });

  it('does not bind task prompts to chat rows', () => {
    const rows = [{ id: 'chat-1', seq: 1, taskDueMs: null }];
    const binding = bindTraceToTurns(rows, taskTurn('turn-a', '2026-10-01T08:00:04.000Z', 'Run.'));
    expect(binding.byInbound.size).toBe(0);
    expect(binding.unbound).toEqual([0, 1, 2]);
  });
});

describe('bindTraceToTurns with records that carry no provider turn id', () => {
  const rows = [{ id: 'task-10', seq: 4, taskDueMs: Date.parse('2026-10-01T10:00:00.000Z') }];
  const bare = (timeline: string, text: string, at: string) =>
    item({ kind: 'other', source: timeline, timestamp: at, text } as Partial<TranscriptItem> & { kind: 'other' });

  it('joins the turn of the next record in the same timeline that has one', () => {
    const items = [
      bare('a', 'before', '2026-10-01T10:00:01.000Z'),
      ...taskTurn('turn-b', '2026-10-01T10:00:03.000Z', 'Run.'),
      bare('a', 'after', '2026-10-01T10:00:05.000Z'),
    ];
    const binding = bindTraceToTurns(rows, items, () => 'a');
    expect(binding.byInbound.get('task-10')).toEqual([0, 1, 2, 3]);
    expect(binding.unbound).toEqual([4]);
  });

  it('does not look across timelines', () => {
    const items = [
      bare('other', 'elsewhere', '2026-10-01T10:00:01.000Z'),
      ...taskTurn('turn-b', '2026-10-01T10:00:03.000Z', 'Run.'),
    ];
    const binding = bindTraceToTurns(rows, items, (index) => (index === 0 ? 'other' : 'a'));
    expect(binding.byInbound.get('task-10')).toEqual([1, 2, 3]);
    expect(binding.unbound).toEqual([0]);
  });

  it('leaves the record unbound when the next turn is not on the page', () => {
    const items = [
      bare('a', 'before', '2026-10-01T10:00:01.000Z'),
      ...taskTurn('turn-old', '2026-10-01T08:00:04.000Z', 'Older.'),
    ];
    expect(bindTraceToTurns(rows, items, () => 'a').unbound).toEqual([0, 1, 2, 3]);
  });
});
