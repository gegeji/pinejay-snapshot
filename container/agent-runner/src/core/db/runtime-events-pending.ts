import fs from 'fs';
import path from 'path';

import { newId } from '@shared/ids.js';

import type { RuntimeEventDetail, RuntimeEventSeverity } from '@shared/runtime-event-kinds.js';

const SUMMARY_HARD_LIMIT = 500;
const OVERFLOW_THRESHOLD = 10000;
const OVERFLOW_DROP_COUNT = 100;

export type RuntimeEventId = string;

export interface RecordRuntimeEventInput {
  severity: RuntimeEventSeverity;
  summary: string;
  agentGroupId?: string | null;
  sessionId?: string | null;
  taskId?: string | null;
  causationId?: RuntimeEventId | null;
  occurredAt?: string;
  detail: RuntimeEventDetail;
}

interface PendingRuntimeEventRow {
  id: string;
  kind: string;
  severity: RuntimeEventSeverity;
  occurred_at: string;
  agent_group_id: string | null;
  session_id: string | null;
  task_id: string | null;
  causation_id: string | null;
  summary: string;
  detail_json: string;
  created_at: string;
}

let _overflowGuard = false;

function nowIso(): string {
  return new Date().toISOString();
}

function clampSummary(summary: string): string {
  if (summary.length <= SUMMARY_HARD_LIMIT) return summary;
  return `${summary.slice(0, SUMMARY_HARD_LIMIT)}[truncated]`;
}

export function ensurePendingDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function listCompleteEventFiles(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

function getPendingCount(dir: string): number {
  return listCompleteEventFiles(dir).length;
}

function dropOldestPending(dir: string, count: number): number {
  let dropped = 0;
  for (const name of listCompleteEventFiles(dir).slice(0, count)) {
    try {
      fs.unlinkSync(path.join(dir, name));
      dropped++;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  return dropped;
}

function safeFileStem(row: PendingRuntimeEventRow): string {
  const time = row.occurred_at.replace(/[^0-9A-Za-z_-]/g, '-');
  const id = row.id.replace(/[^0-9A-Za-z_-]/g, '-');
  return `${time}-${id}`;
}

function insertPendingFile(dir: string, row: PendingRuntimeEventRow): void {
  ensurePendingDir(dir);
  const filePath = path.join(dir, `${safeFileStem(row)}.json`);
  const tmpPath = path.join(dir, `${safeFileStem(row)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  fs.writeFileSync(tmpPath, `${JSON.stringify(row)}\n`, { flag: 'wx' });
  fs.renameSync(tmpPath, filePath);
}

export function recordRuntimeEvent(pendingDir: string, input: RecordRuntimeEventInput): RuntimeEventId {
  const id = newId('evt');
  const occurredAt = input.occurredAt ?? nowIso();
  const createdAt = nowIso();

  let detailJson: string;
  try {
    detailJson = JSON.stringify(input.detail);
  } catch (err) {
    detailJson = JSON.stringify({
      kind: (input.detail as { kind?: string }).kind ?? 'unknown',
      __serialize_error: err instanceof Error ? err.message : String(err),
    });
  }

  if (!_overflowGuard) {
    try {
      const count = getPendingCount(pendingDir);
      if (count >= OVERFLOW_THRESHOLD) {
        const dropped = dropOldestPending(pendingDir, OVERFLOW_DROP_COUNT);
        _overflowGuard = true;
        try {
          recordRuntimeEvent(pendingDir, {
            severity: 'warn',
            summary: `pending overflow: dropped ${dropped} oldest`,
            detail: {
              kind: 'observability.event-write-failed',
              originalKind: 'overflow-drop',
              error: `pending count ${count} >= ${OVERFLOW_THRESHOLD}, dropped ${dropped}`,
            },
          });
        } finally {
          _overflowGuard = false;
        }
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[runtime-events-pending] overflow check failed', err);
    }
  }

  try {
    insertPendingFile(pendingDir, {
      id,
      kind: input.detail.kind,
      severity: input.severity,
      occurred_at: occurredAt,
      agent_group_id: input.agentGroupId ?? null,
      session_id: input.sessionId ?? null,
      task_id: input.taskId ?? null,
      causation_id: input.causationId ?? null,
      summary: clampSummary(input.summary),
      detail_json: detailJson,
      created_at: createdAt,
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[runtime-events-pending] write failed', {
      kind: input.detail.kind,
      err: err instanceof Error ? err.message : String(err),
    });
  }

  return id;
}

export function _resetOverflowGuardForTests(): void {
  _overflowGuard = false;
}
