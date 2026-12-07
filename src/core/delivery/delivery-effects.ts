import type Database from 'better-sqlite3';

import { EFFECTS_TABLE, EFFECTS_TABLE_DDL, effectIntentId } from '../../shared/contracts/shared/effects.js';
import { markDeliveryPart, migrateDeliveredTable } from '../../shared/db/session-db.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { log } from '../../shared/log.js';
import type { Session } from '../../shared/types.js';

const HOST_PROCESS_STARTED_AT = new Date().toISOString();

export type ChannelSendLevel = 'deliver' | 'part';

function ensureChannelSendLedger(db: Database.Database): void {
  db.exec(EFFECTS_TABLE_DDL);
}

function channelSendEffectId(messageId: string, level: ChannelSendLevel, partKey: string): string {
  return effectIntentId({ source: 'channel-send', name: level, turnId: null, messageId, ordinal: 0 }) + `:${partKey}`;
}

function beginChannelSend(
  db: Database.Database,
  call: { messageId: string; level: ChannelSendLevel; partKey: string; at?: string },
): string {
  ensureChannelSendLedger(db);
  const id = channelSendEffectId(call.messageId, call.level, call.partKey);
  db.prepare(
    `INSERT INTO ${EFFECTS_TABLE} (id, source, name, owner, turn_id, message_id, args_digest, status, started_at)
     VALUES (?, 'channel-send', ?, NULL, NULL, ?, ?, 'started', ?)
     ON CONFLICT(id) DO UPDATE SET status = 'started', started_at = excluded.started_at, ended_at = NULL, outcome = NULL`,
  ).run(id, call.level, call.messageId, call.partKey, call.at ?? new Date().toISOString());
  return id;
}

function settleChannelSend(
  db: Database.Database,
  id: string,
  status: 'finished' | 'failed',
  outcome: string | null = null,
): void {
  ensureChannelSendLedger(db);
  db.prepare(
    `UPDATE ${EFFECTS_TABLE} SET status = ?, ended_at = ?, outcome = ? WHERE id = ? AND status = 'started'`,
  ).run(status, new Date().toISOString(), outcome, id);
}

function completeChannelSend(
  db: Database.Database,
  messageId: string,
  effectId: string,
  partKey: string,
  platformMessageId: string | null,
): void {
  ensureChannelSendLedger(db);
  db.transaction(() => {
    markDeliveryPart(db, messageId, partKey, platformMessageId);
    settleChannelSend(db, effectId, 'finished');
  })();
}

export interface UnknownChannelSend {
  readonly messageId: string;
  readonly effectId: string;
  readonly startedAt: string;
  readonly channelType: string | null;
}

export function sealInterruptedChannelSends(
  db: Database.Database,
  startedBefore: string = HOST_PROCESS_STARTED_AT,
): UnknownChannelSend[] {
  ensureChannelSendLedger(db);
  migrateDeliveredTable(db);
  return db.transaction(() => {
    const open = db
      .prepare(
        `SELECT id, name, message_id, args_digest, started_at FROM ${EFFECTS_TABLE}
          WHERE source = 'channel-send' AND status = 'started' AND started_at < ?
          ORDER BY started_at`,
      )
      .all(startedBefore) as Array<{
      id: string;
      name: ChannelSendLevel;
      message_id: string;
      args_digest: string;
      started_at: string;
    }>;
    if (open.length === 0) return [];
    const hasReceipt = db.prepare('SELECT 1 FROM delivery_parts WHERE message_out_id = ? AND part_key = ?');
    const hasPartIntents = db.prepare(
      `SELECT 1 FROM ${EFFECTS_TABLE} WHERE source = 'channel-send' AND name = 'part' AND message_id = ? AND started_at >= ? LIMIT 1`,
    );
    const seal = db.prepare(
      `UPDATE ${EFFECTS_TABLE} SET status = ?, ended_at = ?, outcome = ? WHERE id = ? AND status = 'started'`,
    );
    const now = new Date().toISOString();
    const unknown: UnknownChannelSend[] = [];
    for (const row of open) {
      if (hasReceipt.get(row.message_id, row.args_digest)) {
        seal.run('finished', now, 'receipt written before the Host exited', row.id);
      } else if (row.name === 'deliver' && hasPartIntents.get(row.message_id, row.started_at)) {
        seal.run('failed', now, 'interrupted between platform calls; part receipts resume it', row.id);
      } else {
        seal.run('outcome_unknown', now, 'Host exited during the platform call', row.id);
        unknown.push({ messageId: row.message_id, effectId: row.id, startedAt: row.started_at, channelType: null });
      }
    }
    const hold = db.prepare(
      `INSERT INTO delivered (message_out_id, platform_message_id, status, delivered_at, attempts, next_attempt_at, last_attempt_at, last_error)
       VALUES (?, NULL, 'blocked', datetime('now'), 0, NULL, NULL, ?)
       ON CONFLICT(message_out_id) DO UPDATE SET status = 'blocked', next_attempt_at = NULL, last_error = excluded.last_error
       WHERE delivered.status NOT IN ('delivered', 'cancelled')`,
    );
    const route = db.prepare('SELECT channel_type FROM delivered WHERE message_out_id = ?');
    return unknown.map((call) => {
      hold.run(call.messageId, 'outcome unknown: the Host exited during a platform call');
      const channelType = (route.get(call.messageId) as { channel_type: string | null } | undefined)?.channel_type;
      return { ...call, channelType: channelType ?? null };
    });
  })();
}

export function reportUnknownChannelSends(session: Session, calls: readonly UnknownChannelSend[]): void {
  for (const call of calls) {
    log.warn('Delivery held: platform call outcome unknown after a Host exit', {
      sessionId: session.id,
      messageId: call.messageId,
    });
    recordRuntimeEvent({
      severity: 'warn',
      summary: 'Delivery held: whether the channel received it is unknown',
      agentGroupId: session.agent_group_id,
      sessionId: session.id,
      detail: {
        kind: 'delivery.outcome-unknown',
        messageId: call.messageId,
        effectId: call.effectId,
        channelType: call.channelType,
        startedAt: call.startedAt,
      },
    });
  }
}

export interface ChannelSendLedger {
  begin(level: ChannelSendLevel, partKey: string): Promise<string>;
  fail(effectId: string, error: unknown): Promise<void>;
  complete(effectId: string, partKey: string, platformMessageId: string | null): Promise<void>;
  finish(effectId: string): Promise<void>;
}

export function channelSendLedger(
  messageId: string,
  withDb: <T>(fn: (db: Database.Database) => T) => Promise<T>,
): ChannelSendLedger {
  return {
    begin: (level, partKey) => withDb((db) => beginChannelSend(db, { messageId, level, partKey })),
    fail: (effectId, error) =>
      withDb((db) =>
        settleChannelSend(
          db,
          effectId,
          'failed',
          (error instanceof Error ? error.message : String(error)).slice(0, 200),
        ),
      ),
    complete: (effectId, partKey, platformMessageId) =>
      withDb((db) => completeChannelSend(db, messageId, effectId, partKey, platformMessageId)),
    finish: (effectId) => withDb((db) => settleChannelSend(db, effectId, 'finished', 'recorded as parts')),
  };
}
