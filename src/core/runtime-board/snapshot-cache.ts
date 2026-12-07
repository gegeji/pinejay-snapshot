import { createHash } from 'node:crypto';

import { log } from '../../shared/log.js';
import { markSnapshotDirty } from './realtime-hub.js';
import { collectRuntimeBoardSnapshotV2, toShellSnapshot } from './snapshot-v2.js';
import type { RuntimeBoardShellSnapshot, RuntimeBoardSnapshotV2 } from './types-v2.js';

export const SNAPSHOT_CACHE_TTL_MS = 5000;

export type SnapshotView = 'full' | 'shell';

export interface SnapshotBody {
  body: string;
  etag: string;
}

interface CachedSnapshot {
  at: number;
  value: RuntimeBoardSnapshotV2;
  shell: RuntimeBoardShellSnapshot | null;
  bodies: Partial<Record<SnapshotView, SnapshotBody>>;
}

let cached: CachedSnapshot | null = null;
let dirty = false;
let refreshing = false;
let servedStaleSinceChange = false;
let epoch = 0;

function collectEntry(now: number): CachedSnapshot {
  return { at: now, value: collectRuntimeBoardSnapshotV2(), shell: null, bodies: {} };
}

function scheduleRefresh(now: number): void {
  if (refreshing) return;
  refreshing = true;
  const scheduledIn = epoch;
  setImmediate(() => {
    if (scheduledIn !== epoch) return;
    dirty = false;
    try {
      cached = collectEntry(now);
    } catch (error) {
      dirty = true;
      log.warn('Snapshot recomputation failed', { err: error });
    } finally {
      refreshing = false;
    }
    if (!dirty && servedStaleSinceChange) {
      servedStaleSinceChange = false;
      markSnapshotDirty();
    }
  });
}

function current(now: number): CachedSnapshot {
  if (!cached) {
    cached = collectEntry(now);
    dirty = false;
    return cached;
  }
  if (!dirty && now >= cached.at && now - cached.at < SNAPSHOT_CACHE_TTL_MS) return cached;
  if (dirty) servedStaleSinceChange = true;
  scheduleRefresh(now);
  return cached;
}

export function getCachedSnapshot(now: number = Date.now()): RuntimeBoardSnapshotV2 {
  return current(now).value;
}

export function getCachedShellSnapshot(now: number = Date.now()): RuntimeBoardShellSnapshot {
  const entry = current(now);
  entry.shell ??= toShellSnapshot(entry.value);
  return entry.shell;
}

export function getCachedSnapshotBodyWithEtag(view: SnapshotView, now: number = Date.now()): SnapshotBody {
  const entry = current(now);
  const hit = entry.bodies[view];
  if (hit) return hit;
  entry.shell ??= view === 'shell' ? toShellSnapshot(entry.value) : null;
  const body = JSON.stringify(view === 'shell' ? entry.shell : entry.value);
  const made = { body, etag: `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"` };
  entry.bodies[view] = made;
  return made;
}

export function getCachedSnapshotBody(view: SnapshotView, now: number = Date.now()): string {
  return getCachedSnapshotBodyWithEtag(view, now).body;
}

export function invalidateSnapshotCache(): void {
  dirty = true;
  markSnapshotDirty();
}

export function resetSnapshotCacheForTests(): void {
  epoch += 1;
  cached = null;
  dirty = false;
  refreshing = false;
  servedStaleSinceChange = false;
}

export function _peekCachedAtForTests(): number | null {
  return cached?.at ?? null;
}
