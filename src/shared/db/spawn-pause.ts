import { getDb } from './connection.js';
import type { AuditActorKind } from '../types.js';

const SINGLETON_ID = 'global';

export interface SpawnPauseState {
  paused: boolean;
  reason: string | null;
  actorKind: AuditActorKind;
  actorId: string | null;
  updatedAt: string;
}

interface SpawnPauseRow {
  id: string;
  paused: number;
  reason: string | null;
  actor_kind: AuditActorKind;
  actor_id: string | null;
  updated_at: string;
}

const FAIL_OPEN_STATE: SpawnPauseState = {
  paused: false,
  reason: null,
  actorKind: 'system',
  actorId: null,
  updatedAt: '',
};

export function getSpawnPauseState(): SpawnPauseState {
  const row = getDb().prepare('SELECT * FROM spawn_pause_state WHERE id = ?').get(SINGLETON_ID) as
    SpawnPauseRow | undefined;
  if (!row) return FAIL_OPEN_STATE;
  return {
    paused: row.paused === 1,
    reason: row.reason,
    actorKind: row.actor_kind,
    actorId: row.actor_id,
    updatedAt: row.updated_at,
  };
}

export function isSpawnPaused(): boolean {
  return getSpawnPauseState().paused;
}

export function setSpawnPause(
  paused: boolean,
  opts: { actorKind: AuditActorKind; actorId: string | null; reason?: string | null; now: string },
): void {
  getDb()
    .prepare(
      `INSERT INTO spawn_pause_state (id, paused, reason, actor_kind, actor_id, updated_at)
       VALUES (@id, @paused, @reason, @actor_kind, @actor_id, @updated_at)
       ON CONFLICT(id) DO UPDATE SET
         paused = excluded.paused,
         reason = excluded.reason,
         actor_kind = excluded.actor_kind,
         actor_id = excluded.actor_id,
         updated_at = excluded.updated_at`,
    )
    .run({
      id: SINGLETON_ID,
      paused: paused ? 1 : 0,
      reason: opts.reason ?? null,
      actor_kind: opts.actorKind,
      actor_id: opts.actorId,
      updated_at: opts.now,
    });
}
