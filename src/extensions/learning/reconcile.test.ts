import { describe, expect, test } from 'vitest';

import { classifyLegacyLearningHistory, type LegacyOutboundRow } from './reconcile.js';

function row(
  seq: number,
  id: string,
  kind: string,
  inReplyTo: string | null,
  content: Record<string, unknown>,
): LegacyOutboundRow {
  return {
    seq,
    id,
    kind,
    in_reply_to: inReplyTo,
    timestamp: `2026-08-01T00:00:${String(seq).padStart(2, '0')}.000Z`,
    content: JSON.stringify(content),
  };
}

describe('legacy learning reconciliation', () => {
  test('separates visible delivery from accepted and rejected state outcomes', () => {
    const records = classifyLegacyLearningHistory(
      [
        row(1, 'reply-1', 'chat', 'learner-1', { text: 'A substantive lesson '.repeat(8) }),
        row(2, 'command-1', 'learning_command', 'learner-1', {
          type: 'update_learning_state',
          update: { event: 'teaching_delivered', expected_episode_version: 1 },
        }),
        row(3, 'reply-2', 'chat', 'learner-2', { text: 'A second substantive lesson '.repeat(8) }),
        row(4, 'command-2', 'learning_command', 'learner-2', {
          type: 'update_learning_state',
          update: { event: 'enter_detour', expected_episode_version: 2 },
        }),
      ],
      [
        {
          message_out_id: 'command-1',
          platform_message_id: null,
          status: 'delivered',
          delivered_at: '2026-08-01T00:00:10.000Z',
          last_error: null,
        },
        {
          message_out_id: 'command-2',
          platform_message_id: null,
          status: 'cancelled',
          delivered_at: '2026-08-01T00:00:11.000Z',
          last_error: 'stale version',
        },
      ],
    );
    expect(records.map((record) => record.classification)).toEqual(['committed', 'visible_state_rejected']);
  });

  test('reports duplicates and untyped substantive replies without fabricating state', () => {
    const records = classifyLegacyLearningHistory(
      [
        row(0, 'short-untyped', 'chat', 'learner-short', { text: 'Short visible reply.' }),
        row(1, 'untyped', 'chat', 'learner-0', { text: 'Visible but untyped learning content '.repeat(5) }),
        row(2, 'reply', 'chat', 'learner-1', { text: 'Typed lesson '.repeat(10) }),
        row(3, 'first', 'learning_command', 'learner-1', {
          type: 'update_learning_state',
          update: { event: 'teaching_delivered', expected_episode_version: 1 },
        }),
        row(4, 'second', 'learning_command', 'learner-1', {
          type: 'update_learning_state',
          update: { event: 'advance_main_path', expected_episode_version: 2 },
        }),
      ],
      [],
    );
    expect(records.map((record) => record.classification)).toEqual([
      'visible_without_command',
      'visible_without_command',
      'unsettled',
      'duplicate',
    ]);
  });
});
