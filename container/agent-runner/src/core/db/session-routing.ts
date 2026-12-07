import { withInboundDbSnapshot } from './connection.js';
import { getCurrentTurn } from './current-turn.js';

export interface SessionRouting {
  channel_type: string | null;
  platform_id: string | null;
  thread_id: string | null;
}

export function getSessionRouting(): SessionRouting {
  return withInboundDbSnapshot((db) => {
    try {
      const row = db.prepare('SELECT channel_type, platform_id, thread_id FROM session_routing WHERE id = 1').get() as
        SessionRouting | undefined;
      if (row) return row;
    } catch (error) {
      if (!(error instanceof Error) || !/no such table: session_routing/.test(error.message)) throw error;
    }
    return { channel_type: null, platform_id: null, thread_id: null };
  });
}

export function getCurrentReplyRouting(): SessionRouting {
  const turn = getCurrentTurn();
  if (turn?.classification === 'task' && turn.taskId) {
    const taskId = turn.taskId;
    const row = withInboundDbSnapshot(
      (db) =>
        db
          .prepare(
            "SELECT channel_type,platform_id,thread_id FROM messages_in WHERE id=? AND kind='task' AND channel_type!='agent'",
          )
          .get(taskId) as SessionRouting | null,
    );
    if (row?.channel_type && row.platform_id) return row;
  }
  const ownerId =
    turn?.classification === 'task' || turn?.classification === 'no-turn'
      ? undefined
      : (turn?.inReplyTo ?? turn?.contributorIds.at(-1));
  if (ownerId) {
    const row = withInboundDbSnapshot(
      (db) =>
        db
          .prepare(
            "SELECT channel_type,platform_id,thread_id FROM messages_in WHERE id=? AND kind IN ('chat','chat-sdk','webhook') AND channel_type!='agent'",
          )
          .get(ownerId) as SessionRouting | null,
    );
    if (row?.channel_type && row.platform_id) return row;
  }
  return getSessionRouting();
}
