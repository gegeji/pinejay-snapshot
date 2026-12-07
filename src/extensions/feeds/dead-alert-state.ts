import type Database from 'better-sqlite3';

type DeadAlertStateRow = {
  last_fetch_status: 'ok' | 'retry' | 'dead' | null;
};

export function isCurrentDeadAlert(feedDb: Database.Database, messageId: string): boolean {
  const sourceId = sourceIdFromDeadAlertMessageId(messageId);
  if (sourceId === null) return true;

  const state = feedDb.prepare(`SELECT last_fetch_status FROM feed_state WHERE source_id = ?`).get(sourceId) as
    DeadAlertStateRow | undefined;

  return state?.last_fetch_status === 'dead';
}

function sourceIdFromDeadAlertMessageId(messageId: string): number | null {
  const match = /^feed-dead-alert-(\d+)-\d+$/.exec(messageId);
  if (!match) return null;
  return Number(match[1]);
}
