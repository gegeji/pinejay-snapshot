import { z } from 'zod';
import type Database from 'better-sqlite3';
import type http from 'node:http';

import type { BoardRouteContext } from '../../shared/contracts/host-service.js';
import type { WikiHandoffBoardRow, WikiHandoffBoardView } from '../../shared/contracts/shared/wiki-wire.js';
import { endJson, readJsonBody, writerOf } from './board-http.js';
import {
  dropHandoffs,
  releaseHandoffs,
  type HandoffMode,
  type HandoffRow,
  type HandoffStatus,
} from './chronicle-handoffs.js';
import { WIKI_ERROR_STATUS } from './container-service.js';
import { topicName } from './conversations.js';
import { panelWrite } from './edits.js';
import { WikiInputError } from './store.js';

const MAX_ROWS = 100;
const MAX_KEYS = 200;

function sourceLabel(db: Database.Database, row: HandoffRow): string {
  if (row.origin === 'external') {
    const snapshot = db
      .prepare(
        `SELECT s.session_title FROM external_ingests i JOIN external_snapshots s ON s.id = i.snapshot_id WHERE i.id = ?`,
      )
      .get(row.origin_ref) as { session_title: string } | undefined;
    return snapshot?.session_title ?? row.origin_ref;
  }
  const locator = JSON.parse(row.locator) as { agentGroupId?: unknown };
  return typeof locator.agentGroupId === 'string' ? topicName(locator.agentGroupId) : row.origin_ref;
}

export function handoffBoardView(db: Database.Database, mode: HandoffMode): WikiHandoffBoardView {
  if (mode === 'off') return { mode, held: 0, rows: [] };
  const held = db
    .prepare(`SELECT * FROM chronicle_handoffs WHERE status = 'held' ORDER BY said_at, source_key LIMIT ?`)
    .all(MAX_ROWS) as HandoffRow[];
  const rest = db
    .prepare(
      `SELECT * FROM chronicle_handoffs WHERE status <> 'held' ORDER BY COALESCE(written_at, decided_at, created_at) DESC, source_key LIMIT ?`,
    )
    .all(Math.max(MAX_ROWS - held.length, 0)) as HandoffRow[];
  const count = (
    db.prepare(`SELECT COUNT(*) AS n FROM chronicle_handoffs WHERE status = 'held'`).get() as { n: number }
  ).n;
  const rows: WikiHandoffBoardRow[] = [...held, ...rest].map((row) => ({
    sourceKey: row.source_key,
    status: row.status,
    sourceVerified: row.source_verified === 1,
    origin: row.origin,
    sourceLabel: sourceLabel(db, row),
    saidAt: row.said_at,
    text: row.text,
    note: row.note,
    fragmentId: row.fragment_id,
  }));
  return { mode, held: count, rows };
}

export type HandoffBoardAction = 'release' | 'drop' | 'revoke' | 'release-all' | 'drop-all';
const released = z.looseObject({ released: z.array(z.string()) });
const dropped = z.looseObject({ dropped: z.array(z.string()) });
const storedResults = {
  release: released,
  'release-all': released,
  drop: dropped,
  'drop-all': dropped,
  revoke: z.looseObject({ revoked: z.array(z.string()) }),
} satisfies Record<HandoffBoardAction, z.ZodType>;

const ACTIONS: readonly HandoffBoardAction[] = ['release', 'drop', 'revoke', 'release-all', 'drop-all'];

function keysOf(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_KEYS ||
    !value.every((key) => typeof key === 'string' && key)
  ) {
    throw new WikiInputError('invalid', `keys is a list of 1 to ${MAX_KEYS} source keys`);
  }
  return [...new Set(value as string[])];
}

function asInput<T>(work: () => T): T {
  try {
    return work();
  } catch (err) {
    if (err instanceof WikiInputError) throw err;
    throw new WikiInputError('invalid', err instanceof Error ? err.message : String(err));
  }
}

export function revokeWrittenHandoffs(
  db: Database.Database,
  input: { keys: readonly string[]; actor: string },
  now: Date,
): { revoked: string[] } {
  const at = now.toISOString();
  return db.transaction(() => {
    for (const key of input.keys) {
      const row = db.prepare('SELECT status FROM chronicle_handoffs WHERE source_key = ?').get(key) as
        { status: HandoffStatus } | undefined;
      if (!row) throw new WikiInputError('invalid', `No hand-off ${key}`);
      if (row.status !== 'written') {
        throw new WikiInputError('invalid', `Hand-off ${key} is ${row.status}; only a written one is revoked`);
      }
      db.prepare(
        `UPDATE chronicle_handoffs SET status = 'revoked', revoked_at = ?, decided_by = ?, decided_at = ? WHERE source_key = ?`,
      ).run(at, input.actor, at, key);
    }
    return { revoked: [...input.keys] };
  })();
}

export function applyHandoffAction(
  db: Database.Database,
  action: HandoffBoardAction,
  body: Record<string, unknown>,
  actor: string,
  now: Date,
): unknown {
  const keys = action === 'release-all' || action === 'drop-all' ? [] : keysOf(body.keys);
  return panelWrite(
    db,
    {
      requestId: body.requestId,
      action: `handoff-${action}`,
      actor,
      target: keys.length ? keys.join(',').slice(0, 500) : 'all',
    },
    now,
    () =>
      asInput(() => {
        if (action === 'release') return releaseHandoffs(db, { keys, actor }, now);
        if (action === 'drop') return dropHandoffs(db, { keys, actor }, now);
        if (action === 'revoke') return revokeWrittenHandoffs(db, { keys, actor }, now);
        const held = db
          .prepare(
            `SELECT source_key FROM chronicle_handoffs WHERE status = 'held' ${action === 'release-all' ? 'AND source_verified = 1' : ''}`,
          )
          .all() as { source_key: string }[];
        const all = held.map((row) => row.source_key);
        if (all.length === 0) return action === 'release-all' ? { released: [] } : { dropped: [] };
        return action === 'release-all'
          ? releaseHandoffs(db, { keys: all, actor }, now)
          : dropHandoffs(db, { keys: all, actor }, now);
      }),
    storedResults[action],
  );
}

export async function handoffBoardRoute(
  db: Database.Database,
  mode: HandoffMode,
  now: Date,
  method: string,
  parts: readonly string[],
  req: http.IncomingMessage,
  res: http.ServerResponse,
  context: BoardRouteContext,
): Promise<boolean> {
  if (parts[0] !== 'chronicle-handoffs') return false;
  if (method === 'GET' && parts.length === 1) {
    endJson(res, 200, handoffBoardView(db, mode));
    return true;
  }
  const action = parts[1] as HandoffBoardAction;
  if (method !== 'POST' || parts.length !== 2 || !ACTIONS.includes(action)) return false;
  if (context.bearer) {
    endJson(res, 403, { error: 'bearer_not_allowed' });
    return true;
  }
  const actor = writerOf(context);
  if (!actor) {
    endJson(res, 403, { error: 'website_login_required' });
    return true;
  }
  if (mode === 'off') {
    endJson(res, 403, { error: 'handoff-off', message: 'The hand-off to Chronicle is off' });
    return true;
  }
  const body = await readJsonBody(req);
  const auditBase = {
    actorKind: 'user' as const,
    actorId: actor,
    action: `wiki_handoff_${action.replace('-', '_')}`,
    targetKind: 'wiki_chronicle_handoff',
    operationId: body && typeof body.requestId === 'string' ? body.requestId : null,
  };
  try {
    if (!body) throw new WikiInputError('invalid', 'The body is a JSON object');
    const result = applyHandoffAction(db, action, body, actor, now);
    context.recordAudit({
      ...auditBase,
      status: 'succeeded',
      targetId: Array.isArray(body.keys) ? String(body.keys.length) : 'all',
      summary: `Wiki hand-off ${action}`,
    });
    endJson(res, 200, result);
  } catch (err) {
    if (!(err instanceof WikiInputError)) throw err;
    context.recordAudit({ ...auditBase, status: 'rejected', targetId: null, summary: err.code });
    endJson(res, WIKI_ERROR_STATUS[err.code], { error: err.code, message: err.message });
  }
  return true;
}
