import { createHash } from 'node:crypto';

import { EFFECTS_TABLE, effectIntentId } from '@shared/effects.js';
import { getOutboundDb } from './connection.js';

export const REPLAY_SAFE_TOOLS: ReadonlySet<string> = new Set([
  'Read',
  'Glob',
  'Grep',
  'LS',
  'NotebookRead',
  'WebSearch',
  'WebFetch',
  'TodoWrite',
  'BashOutput',
]);

export function isReplaySafeTool(toolName: string): boolean {
  return REPLAY_SAFE_TOOLS.has(toolName);
}

function argsDigest(input: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(input) ?? 'null';
  } catch {
    text = String(input);
  }
  return createHash('sha256').update(text).digest('hex');
}

export function beginToolEffect(call: {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly turnId: string | null;
  readonly messageId: string | null;
  readonly ordinal: number;
  readonly input: unknown;
  readonly at: string;
}): string | null {
  if (isReplaySafeTool(call.toolName)) return null;
  const id = effectIntentId({
    source: 'tool',
    name: call.toolName,
    turnId: call.toolCallId,
    messageId: call.messageId,
    ordinal: call.ordinal,
  });
  getOutboundDb()
    .prepare(
      `INSERT INTO ${EFFECTS_TABLE} (id, source, name, owner, turn_id, message_id, args_digest, status, started_at)
       VALUES (?, 'tool', ?, NULL, ?, ?, ?, 'started', ?)
       ON CONFLICT(id) DO NOTHING`,
    )
    .run(id, call.toolName, call.turnId, call.messageId, argsDigest(call.input), call.at);
  return id;
}

export function settleToolEffect(id: string, status: 'finished' | 'failed', at: string): void {
  getOutboundDb()
    .prepare(`UPDATE ${EFFECTS_TABLE} SET status = ?, ended_at = ? WHERE id = ? AND status = 'started'`)
    .run(status, at, id);
}

export interface UnknownToolEffect {
  readonly id: string;
  readonly name: string;
  readonly messageId: string | null;
  readonly startedAt: string;
}

export function sealInterruptedToolEffects(at: string): UnknownToolEffect[] {
  const db = getOutboundDb();
  return db.transaction(() => {
    const open = db
      .prepare(
        `SELECT id, name, message_id, started_at FROM ${EFFECTS_TABLE}
          WHERE source = 'tool' AND status = 'started' ORDER BY started_at`,
      )
      .all() as Array<{ id: string; name: string; message_id: string | null; started_at: string }>;
    const seal = db.prepare(
      `UPDATE ${EFFECTS_TABLE} SET status = 'outcome_unknown', ended_at = ?, outcome = ? WHERE id = ?`,
    );
    for (const row of open) seal.run(at, 'container ended before the tool reported its end', row.id);
    return open.map((row) => ({ id: row.id, name: row.name, messageId: row.message_id, startedAt: row.started_at }));
  })();
}

export function unknownToolEffectsFor(messageIds: readonly string[]): UnknownToolEffect[] {
  if (messageIds.length === 0) return [];
  const rows = getOutboundDb()
    .prepare(
      `SELECT id, name, message_id, started_at FROM ${EFFECTS_TABLE}
        WHERE source = 'tool' AND status = 'outcome_unknown'
          AND message_id IN (${messageIds.map(() => '?').join(', ')})
        ORDER BY started_at`,
    )
    .all(...messageIds) as Array<{ id: string; name: string; message_id: string | null; started_at: string }>;
  return rows.map((row) => ({ id: row.id, name: row.name, messageId: row.message_id, startedAt: row.started_at }));
}
