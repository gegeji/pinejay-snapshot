import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

import { getDb } from '../../shared/db/connection.js';
import { getSession, updateSession } from '../../shared/db/sessions.js';
import {
  hostOutboundPendingDir,
  inboundDbPath,
  outboundDbPath,
  removeSentImages,
  runtimeEventsPendingDir,
  sessionDir,
  sessionsBaseDir,
} from './session-manager.js';
import type { Session } from '../../shared/types.js';

export const TRANSIENT_RUN_GROUP_IDS: readonly string[] = ['chronicle_auditor', 'chronicle_adjudicator', 'soul_agent'];
export const TRANSIENT_RUN_THREAD_PREFIX = 'auditor:';
export const TRANSIENT_RUN_RETENTION_DAYS = 7;
export const TRANSIENT_RUN_CLOSE_GRACE_MS = 30 * 60 * 1000;

const SESSION_ID_PATTERN = /^sess-[A-Za-z0-9-]+$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export type TransientRunAction = 'close' | 'delete' | 'keep';

export interface TransientRunPlanItem {
  sessionId: string;
  agentGroupId: string;
  status: Session['status'];
  action: TransientRunAction;
  reason: string;
  finishedAt: string | null;
  bytes: number | null;
}

export interface TransientRunPlanOptions {
  now: Date;
  isContainerRunning: (sessionId: string) => boolean;
  retentionDays?: number;
  measureBytes?: boolean;
}

export interface TransientRunApplyResult {
  closed: string[];
  deleted: string[];
  bytesFreed: number;
  refused: Array<{ sessionId: string; reason: string }>;
  archived: string[];
  archiveFailed: Array<{ sessionId: string; reason: string }>;
  deferred: number;
}

export function isTransientRunSession(session: Pick<Session, 'agent_group_id' | 'thread_id'>): boolean {
  return (
    TRANSIENT_RUN_GROUP_IDS.includes(session.agent_group_id) &&
    typeof session.thread_id === 'string' &&
    session.thread_id.startsWith(TRANSIENT_RUN_THREAD_PREFIX)
  );
}

function listTransientRunSessions(): Session[] {
  const placeholders = TRANSIENT_RUN_GROUP_IDS.map(() => '?').join(', ');
  return getDb()
    .prepare(
      `SELECT * FROM sessions
        WHERE agent_group_id IN (${placeholders})
          AND thread_id LIKE ? || '%'
        ORDER BY created_at ASC`,
    )
    .all(...TRANSIENT_RUN_GROUP_IDS, TRANSIENT_RUN_THREAD_PREFIX) as Session[];
}

function parseTimestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? null : parsed;
}

function directoryBytes(dir: string): number {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) total += fs.lstatSync(full).size;
    }
  }
  return total;
}

function nonEmptyDir(dir: string): boolean {
  return fs.existsSync(dir) && fs.readdirSync(dir).length > 0;
}

interface RunState {
  finished: boolean;
  reason: string;
  finishedAtMs: number | null;
}

function readRunState(session: Session): RunState {
  const inPath = inboundDbPath(session.agent_group_id, session.id);
  const outPath = outboundDbPath(session.agent_group_id, session.id);
  if (!fs.existsSync(inPath)) return { finished: false, reason: 'inbound.db missing', finishedAtMs: null };

  const inbound = new Database(inPath, { readonly: true, fileMustExist: true });
  try {
    const counts = inbound
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status IN ('completed', 'failed') THEN 1 ELSE 0 END) AS terminal
           FROM messages_in`,
      )
      .get() as { total: number; terminal: number | null };
    if (counts.total === 0) return { finished: false, reason: 'no task recorded', finishedAtMs: null };
    if ((counts.terminal ?? 0) < counts.total)
      return { finished: false, reason: 'task not finished', finishedAtMs: null };

    let finishedAtMs = parseTimestamp(
      (inbound.prepare(`SELECT MAX(timestamp) AS t FROM messages_in`).get() as { t: string | null }).t,
    );
    if (fs.existsSync(outPath)) {
      const delivered = new Set(
        (inbound.prepare(`SELECT message_out_id FROM delivered`).all() as Array<{ message_out_id: string }>).map(
          (row) => row.message_out_id,
        ),
      );
      const outbound = new Database(outPath, { readonly: true, fileMustExist: true });
      try {
        const outIds = outbound.prepare(`SELECT id FROM messages_out`).all() as Array<{ id: string }>;
        if (outIds.some((row) => !delivered.has(row.id))) {
          return { finished: false, reason: 'outbound not delivered', finishedAtMs: null };
        }
        for (const sql of [
          `SELECT MAX(status_changed) AS t FROM processing_ack`,
          `SELECT MAX(timestamp) AS t FROM messages_out`,
        ]) {
          const t = parseTimestamp((outbound.prepare(sql).get() as { t: string | null }).t);
          if (t !== null && (finishedAtMs === null || t > finishedAtMs)) finishedAtMs = t;
        }
      } finally {
        outbound.close();
      }
    }
    if (
      nonEmptyDir(runtimeEventsPendingDir(session.agent_group_id, session.id)) ||
      nonEmptyDir(hostOutboundPendingDir(session.agent_group_id, session.id))
    ) {
      return { finished: false, reason: 'pending host files', finishedAtMs: null };
    }
    if (finishedAtMs === null) return { finished: false, reason: 'finish time unknown', finishedAtMs: null };
    return { finished: true, reason: 'finished', finishedAtMs };
  } finally {
    inbound.close();
  }
}

function classify(session: Session, opts: TransientRunPlanOptions): TransientRunPlanItem {
  const retentionMs = (opts.retentionDays ?? TRANSIENT_RUN_RETENTION_DAYS) * DAY_MS;
  const dir = sessionDir(session.agent_group_id, session.id);
  const base: TransientRunPlanItem = {
    sessionId: session.id,
    agentGroupId: session.agent_group_id,
    status: session.status,
    action: 'keep',
    reason: '',
    finishedAt: null,
    bytes: null,
  };
  if (!fs.existsSync(dir)) {
    if (session.status === 'closed') return { ...base, reason: 'already reclaimed' };
    const createdMs = parseTimestamp(session.created_at);
    if (createdMs !== null && opts.now.getTime() - createdMs >= TRANSIENT_RUN_CLOSE_GRACE_MS) {
      return { ...base, action: 'close', reason: 'directory missing' };
    }
    return { ...base, reason: 'directory missing' };
  }
  if (opts.measureBytes) base.bytes = directoryBytes(dir);
  if (session.container_status !== 'stopped' || opts.isContainerRunning(session.id)) {
    return { ...base, reason: 'container running' };
  }

  const state = readRunState(session);
  const finishedAt = state.finishedAtMs === null ? null : new Date(state.finishedAtMs).toISOString();
  if (!state.finished || state.finishedAtMs === null) return { ...base, reason: state.reason, finishedAt };

  const age = opts.now.getTime() - state.finishedAtMs;
  if (age >= retentionMs) return { ...base, action: 'delete', reason: 'finished beyond retention', finishedAt };
  if (session.status === 'active' && age >= TRANSIENT_RUN_CLOSE_GRACE_MS) {
    return { ...base, action: 'close', reason: 'finished', finishedAt };
  }
  return { ...base, reason: 'within retention', finishedAt };
}

export function planTransientRunSessions(opts: TransientRunPlanOptions): TransientRunPlanItem[] {
  return listTransientRunSessions().map((session) => {
    try {
      return classify(session, opts);
    } catch (err) {
      return {
        sessionId: session.id,
        agentGroupId: session.agent_group_id,
        status: session.status,
        action: 'keep' as const,
        reason: `unreadable: ${err instanceof Error ? err.message : String(err)}`,
        finishedAt: null,
        bytes: null,
      };
    }
  });
}

function containedSessionDir(agentGroupId: string, sessionId: string): string | null {
  if (!SESSION_ID_PATTERN.test(sessionId) || !TRANSIENT_RUN_GROUP_IDS.includes(agentGroupId)) return null;
  const dir = sessionDir(agentGroupId, sessionId);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
  const expectedParent = path.join(fs.realpathSync(sessionsBaseDir()), agentGroupId);
  return path.dirname(fs.realpathSync(dir)) === expectedParent ? dir : null;
}

export function applyTransientRunSessionPlan(
  plan: TransientRunPlanItem[],
  opts: TransientRunPlanOptions & {
    maxDeletes?: number;
    archiveBeforeDelete: (session: Session, now: Date) => void;
  },
): TransientRunApplyResult {
  const result: TransientRunApplyResult = {
    closed: [],
    deleted: [],
    bytesFreed: 0,
    refused: [],
    archived: [],
    archiveFailed: [],
    deferred: 0,
  };
  for (const item of plan) {
    if (item.action === 'keep') continue;
    if (item.action === 'delete' && opts.maxDeletes !== undefined && result.deleted.length >= opts.maxDeletes) {
      result.deferred++;
      continue;
    }
    const session = getSession(item.sessionId);
    if (!session || !isTransientRunSession(session)) {
      result.refused.push({ sessionId: item.sessionId, reason: 'row changed or missing' });
      continue;
    }
    let current: TransientRunPlanItem;
    try {
      current = classify(session, { ...opts, measureBytes: false });
    } catch (err) {
      result.refused.push({ sessionId: item.sessionId, reason: `recheck failed: ${String(err)}` });
      continue;
    }
    if (current.action === 'keep') {
      result.refused.push({ sessionId: item.sessionId, reason: `no longer eligible: ${current.reason}` });
      continue;
    }

    if (session.status === 'active') {
      updateSession(session.id, { status: 'closed' });
      result.closed.push(session.id);
    }
    if (current.action !== 'delete') continue;

    const dir = containedSessionDir(session.agent_group_id, session.id);
    if (!dir) {
      result.refused.push({ sessionId: session.id, reason: 'directory failed containment check' });
      continue;
    }
    try {
      opts.archiveBeforeDelete(session, opts.now);
    } catch (err) {
      const reason = `archive failed: ${err instanceof Error ? err.message : String(err)}`;
      result.refused.push({ sessionId: session.id, reason });
      result.archiveFailed.push({ sessionId: session.id, reason });
      continue;
    }
    result.archived.push(session.id);
    const bytes = directoryBytes(dir);
    fs.rmSync(dir, { recursive: true, force: false });
    removeSentImages(session.agent_group_id, session.id);
    result.deleted.push(session.id);
    result.bytesFreed += bytes;
  }
  return result;
}
