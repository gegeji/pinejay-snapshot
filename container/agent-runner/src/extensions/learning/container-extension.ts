import { defineContainerExtension } from '../../shared/container-extensions.js';
import { getOutboundDb } from '../../core/db/connection.js';
import { learningAnchorForBatch } from './anchor.js';

const LEARNING_CARD_TYPES: ReadonlySet<unknown> = new Set(['learning_activity', 'learning_feedback', 'learning_turn']);

export function findLearningActivityOutbound<T extends { id: string }>(rows: readonly T[]): T | undefined {
  if (rows.length === 0) return undefined;
  const placeholders = rows.map(() => '?').join(', ');
  const marked = new Set(
    (
      getOutboundDb()
        .prepare(`SELECT id, content FROM messages_out WHERE id IN (${placeholders})`)
        .all(...rows.map((row) => row.id)) as Array<{ id: string; content: string }>
    )
      .filter((row) => {
        try {
          return LEARNING_CARD_TYPES.has((JSON.parse(row.content) as { type?: unknown }).type);
        } catch {
          return false;
        }
      })
      .map((row) => row.id),
  );
  return rows.find((row) => marked.has(row.id));
}

export const learningContainerExtension = defineContainerExtension({
  id: 'learning',
  owner: 'learning',
  setup(api) {
    api.on('before_agent_start', {
      name: 'anchor',
      handle({ batch }) {
        const learningAnchorId = learningAnchorForBatch(batch.filter((message) => message.trigger === 1));
        return learningAnchorId ? { decision: 'continue', annotations: { learningAnchorId } } : undefined;
      },
    });
    api.on('before_result_delivery', {
      name: 'card-owns-final-text',
      handle({ visibleOutbound }) {
        const card = findLearningActivityOutbound(visibleOutbound);
        return card
          ? {
              decision: 'suppress',
              reason: `learning transition already sent this turn — suppressing provider final text after activity (row ${card.id})`,
            }
          : undefined;
      },
    });
  },
});
