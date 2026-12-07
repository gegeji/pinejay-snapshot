import type Database from 'better-sqlite3';
import type { RuntimeEventDetail, RuntimeEventSeverity } from '../../contracts/shared/runtime-event-kinds.js';
import type { RuleCandidate } from '../rule.js';

type StreakKind = 'aggregator.error-streak' | 'aggregator.silent-streak';
type StreakDetail = Extract<RuntimeEventDetail, { kind: StreakKind }>;

const DEFAULT_MAX_GAP_MS = 7 * 24 * 3600 * 1000;
const STREAK_N = 3;

interface OutcomeRow {
  task_id: string;
  detail_json: string;
  occurred_at: string;
}

interface OutcomeDetail {
  seriesId: string | null;
  outcomeStatus?: 'completed' | 'failed' | 'cancelled' | 'unknown';
}

export interface StreakConfig {
  kind: StreakKind;
  severity: RuntimeEventSeverity;
  label: string;
  dedupeKeyPrefix: string;
  matches: (detail: OutcomeDetail, taskId: string) => boolean;
}

export function detectStreak(db: Database.Database, config: StreakConfig, now: Date = new Date()): RuleCandidate[] {
  const cutoff = new Date(now.getTime() - DEFAULT_MAX_GAP_MS).toISOString();
  const rows = db
    .prepare<[string, number]>(
      `
        SELECT task_id, detail_json, occurred_at
        FROM (
          SELECT task_id, detail_json, occurred_at,
                 ROW_NUMBER() OVER (
                   PARTITION BY json_extract(detail_json, '$.seriesId')
                   ORDER BY occurred_at DESC
                 ) AS series_rank
          FROM runtime_events
          WHERE kind = 'task.outcome'
            AND occurred_at >= ?
            AND json_extract(detail_json, '$.seriesId') IS NOT NULL
            AND (
              agent_group_id IS NULL
              OR agent_group_id NOT IN (SELECT id FROM agent_groups WHERE archived_at IS NOT NULL)
            )
        )
        WHERE series_rank <= ?
        ORDER BY occurred_at DESC
      `,
    )
    .all(cutoff, STREAK_N) as OutcomeRow[];

  const bySeries = new Map<string, Array<{ taskId: string; matched: boolean; occurredAt: string }>>();
  for (const row of rows) {
    const detail = JSON.parse(row.detail_json) as OutcomeDetail;
    if (!detail.seriesId) continue;
    const list = bySeries.get(detail.seriesId) ?? [];
    list.push({ taskId: row.task_id, matched: config.matches(detail, row.task_id), occurredAt: row.occurred_at });
    bySeries.set(detail.seriesId, list);
  }

  const candidates: RuleCandidate[] = [];
  for (const [seriesId, list] of bySeries.entries()) {
    if (list.length < STREAK_N) continue;
    const lastN = list.slice(0, STREAK_N);
    if (!lastN.every((x) => x.matched)) continue;
    const oldest = new Date(lastN[STREAK_N - 1].occurredAt).getTime();
    const newest = new Date(lastN[0].occurredAt).getTime();
    if (newest - oldest > DEFAULT_MAX_GAP_MS) continue;

    candidates.push({
      detail: {
        kind: config.kind,
        seriesId,
        streakN: STREAK_N,
        taskIds: lastN.map((x) => x.taskId),
        windowStartedAt: lastN[STREAK_N - 1].occurredAt,
        windowEndedAt: lastN[0].occurredAt,
      } as StreakDetail,
      severity: config.severity,
      agentGroupId: null,
      sessionId: null,
      taskId: null,
      causationId: null,
      summary: `${seriesId} ${config.label} ${STREAK_N}/${STREAK_N}`,
      dedupeKey: `${config.dedupeKeyPrefix}:${seriesId}`,
      dedupeWindowMs: 24 * 3600 * 1000,
    });
  }
  return candidates;
}
