export const EFFECTS_TABLE = 'effects';

export const EFFECT_STATUSES = ['started', 'finished', 'failed', 'outcome_unknown', 'parked'] as const;
export type EffectStatus = (typeof EFFECT_STATUSES)[number];

export const EFFECT_SOURCES = ['tool', 'delivery-action', 'outbound-kind', 'channel-send'] as const;
export type EffectSource = (typeof EFFECT_SOURCES)[number];

export const EFFECT_RECOVERY_ACTIONS = ['park', 'outcome-unknown'] as const;
export type EffectRecoveryAction = (typeof EFFECT_RECOVERY_ACTIONS)[number];

export interface EffectIntentRow {
  readonly id: string;
  readonly source: EffectSource;
  readonly name: string;
  readonly owner: string | null;
  readonly turnId: string | null;
  readonly messageId: string | null;
  readonly argsDigest: string;
  readonly status: EffectStatus;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly outcome: string | null;
}

export const EFFECTS_TABLE_DDL = `CREATE TABLE IF NOT EXISTS ${EFFECTS_TABLE} (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  name TEXT NOT NULL,
  owner TEXT,
  turn_id TEXT,
  message_id TEXT,
  args_digest TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  outcome TEXT
)`;

export function effectIntentId(parts: {
  readonly source: EffectSource;
  readonly name: string;
  readonly turnId: string | null;
  readonly messageId: string | null;
  readonly ordinal: number;
}): string {
  if (!Number.isInteger(parts.ordinal) || parts.ordinal < 0)
    throw new Error('Effect ordinal must be a non-negative integer');
  return ['effect', parts.source, parts.name, parts.turnId ?? '-', parts.messageId ?? '-', String(parts.ordinal)].join(
    ':',
  );
}

export function isOpenEffect(row: Pick<EffectIntentRow, 'status'>): boolean {
  return row.status === 'started';
}

export type TaskDedupeKey = string & { readonly __taskDedupeKey: unique symbol };
export type MessageRequestId = string & { readonly __messageRequestId: unique symbol };

export function taskDedupeKey(taskId: string): TaskDedupeKey {
  if (!taskId) throw new Error('Task dedupe key must not be empty');
  return taskId as TaskDedupeKey;
}

export function messageRequestId(messageId: string): MessageRequestId {
  if (!messageId) throw new Error('Message request id must not be empty');
  return messageId as MessageRequestId;
}

export function recurringOccurrenceId(seriesId: string, processAfter: string): string {
  if (!seriesId || !processAfter) throw new Error('Recurring occurrence id needs a series id and a due time');
  const due = new Date(processAfter);
  if (Number.isNaN(due.getTime())) throw new Error(`Recurring occurrence due time is not a date: ${processAfter}`);
  return `${seriesId}@${due.toISOString()}`;
}
