import { getOutboundDb, withInboundDbSnapshot } from '../../core/db/connection.js';
import { getCurrentTurn } from '../../core/db/current-turn.js';
import type { SessionRouting } from '../../core/db/session-routing.js';
import { TIMEZONE, parseZonedToUtc } from '../../core/timezone.js';

export const PROACTIVE_DAILY_LIMIT = 5;

export interface ProactiveTurn {
  readonly taskId: string;
  readonly kind: string;
  readonly route: SessionRouting;
  readonly sentElsewhereToday: number;
}

export function currentProactiveTurn(): ProactiveTurn | null {
  const turn = getCurrentTurn();
  if (turn?.classification !== 'task' || !turn.taskId) return null;
  const taskId = turn.taskId;
  let row: {
    content: string;
    channel_type: string | null;
    platform_id: string | null;
    thread_id: string | null;
  } | null;
  try {
    row = withInboundDbSnapshot(
      (db) =>
        (db
          .prepare(
            "SELECT content, channel_type, platform_id, thread_id FROM messages_in WHERE id = ? AND kind = 'task'",
          )
          .get(taskId) as typeof row | undefined) ?? null,
    );
  } catch (err) {
    if (err instanceof Error && /no such (column|table)/.test(err.message)) return null;
    throw err;
  }
  if (!row) return null;
  let parsed: { proactive?: unknown; proactive_sent_today?: unknown };
  try {
    parsed = JSON.parse(row.content) as typeof parsed;
  } catch {
    return null;
  }
  const kind = parsed.proactive;
  if (typeof kind !== 'string' || kind.length === 0) return null;
  const elsewhere = parsed.proactive_sent_today;
  return {
    taskId,
    kind,
    route: { channel_type: row.channel_type, platform_id: row.platform_id, thread_id: row.thread_id },
    sentElsewhereToday: typeof elsewhere === 'number' && Number.isFinite(elsewhere) && elsewhere > 0 ? elsewhere : 0,
  };
}

export function startOfLocalDay(now: Date = new Date()): string {
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  return parseZonedToUtc(`${date}T00:00:00`, TIMEZONE).toISOString();
}

export function proactiveSendsToday(now: Date = new Date(), sentElsewhere = 0): number {
  const since = startOfLocalDay(now);
  const dueSince = new Date(Date.parse(since) - 2 * 86_400_000).toISOString();
  const { ids, recorded } = withInboundDbSnapshot((db) => ({
    ids: (
      db
        .prepare(
          `SELECT id FROM messages_in
            WHERE kind = 'task' AND json_extract(content, '$.proactive') IS NOT NULL
              AND (process_after IS NULL OR process_after >= ?)`,
        )
        .all(dueSince) as Array<{ id: string }>
    ).map((row) => row.id),
    recorded: (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM messages_in
            WHERE kind = 'chat' AND json_extract(content, '$.proactive_record') IS NOT NULL AND timestamp >= ?`,
        )
        .get(since) as { n: number }
    ).n,
  }));
  const base = recorded + sentElsewhere;
  if (ids.length === 0) return base;
  const row = getOutboundDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM messages_out
        WHERE kind = 'chat' AND timestamp >= ? AND json_extract(content, '$.operation') IS NULL
          AND in_reply_to IN (${ids.map(() => '?').join(', ')})`,
    )
    .get(since, ...ids) as { n: number };
  return base + row.n;
}

export function outboundRowExists(id: string): boolean {
  return getOutboundDb().prepare('SELECT 1 AS found FROM messages_out WHERE id = ?').get(id) != null;
}
