import { currentIncarnationId, getOutboundDb } from './connection.js';

export const CURRENT_TURN_KEY = 'current_turn';
export const CURRENT_TURN_VERSION = 1 as const;

export type CurrentTurnClassification = 'task' | 'chat' | 'no-turn' | 'ambiguous';

export interface CurrentTurnState {
  schemaVersion: typeof CURRENT_TURN_VERSION;
  classification: CurrentTurnClassification;
  sessionId: string;
  incarnationId: string;
  turnId?: string;
  taskId?: string;
  taskIds: string[];
  seriesId?: string;
  inReplyTo?: string;
  learningAnchorId?: string;
  contributorIds: string[];
  startedAt: string;
  updatedAt: string;
}

export interface SetCurrentTurnInput {
  classification: CurrentTurnClassification;
  sessionId: string;
  turnId?: string | null;
  taskId?: string | null;
  taskIds?: string[];
  seriesId?: string | null;
  inReplyTo?: string | null;
  learningAnchorId?: string | null;
  contributorIds?: string[];
  startedAt?: string;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isClassification(value: unknown): value is CurrentTurnClassification {
  return value === 'task' || value === 'chat' || value === 'no-turn' || value === 'ambiguous';
}

export function setCurrentTurn(input: SetCurrentTurnInput): CurrentTurnState {
  const now = new Date().toISOString();
  const state: CurrentTurnState = {
    schemaVersion: CURRENT_TURN_VERSION,
    classification: input.classification,
    sessionId: input.sessionId,
    incarnationId: currentIncarnationId(),
    startedAt: input.startedAt ?? now,
    updatedAt: now,
    taskIds:
      input.taskIds?.filter((item) => typeof item === 'string' && item.length > 0) ??
      (optionalString(input.taskId) ? [optionalString(input.taskId)!] : []),
    contributorIds: input.contributorIds?.filter((item) => typeof item === 'string' && item.length > 0) ?? [],
    ...(optionalString(input.turnId) ? { turnId: optionalString(input.turnId) } : {}),
    ...(optionalString(input.taskId) ? { taskId: optionalString(input.taskId) } : {}),
    ...(optionalString(input.seriesId) ? { seriesId: optionalString(input.seriesId) } : {}),
    ...(optionalString(input.inReplyTo) ? { inReplyTo: optionalString(input.inReplyTo) } : {}),
    ...(optionalString(input.learningAnchorId) ? { learningAnchorId: optionalString(input.learningAnchorId) } : {}),
  };

  getOutboundDb()
    .prepare('INSERT OR REPLACE INTO session_state (key, value, updated_at) VALUES (?, ?, ?)')
    .run(CURRENT_TURN_KEY, JSON.stringify(state), now);
  return state;
}

export function getCurrentTurn(): CurrentTurnState | undefined {
  const row = getOutboundDb().prepare('SELECT value FROM session_state WHERE key = ?').get(CURRENT_TURN_KEY) as
    { value: string } | undefined;
  if (!row) return undefined;

  let value: unknown;
  try {
    value = JSON.parse(row.value);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;

  const raw = value as Record<string, unknown>;
  if (raw.schemaVersion !== CURRENT_TURN_VERSION) return undefined;
  if (!isClassification(raw.classification)) return undefined;
  if (typeof raw.sessionId !== 'string' || typeof raw.incarnationId !== 'string') return undefined;
  if (raw.incarnationId !== currentIncarnationId()) return undefined;
  if (typeof raw.startedAt !== 'string' || typeof raw.updatedAt !== 'string') return undefined;

  const turnId = optionalString(raw.turnId);
  const taskId = optionalString(raw.taskId);
  const seriesId = optionalString(raw.seriesId);
  const inReplyTo = optionalString(raw.inReplyTo);
  const learningAnchorId = optionalString(raw.learningAnchorId);
  const taskIds = Array.isArray(raw.taskIds)
    ? raw.taskIds.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
  const contributorIds = Array.isArray(raw.contributorIds)
    ? raw.contributorIds.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];

  if (raw.classification === 'task' && (!taskId || taskIds.length !== 1 || taskIds[0] !== taskId)) return undefined;
  if (raw.classification !== 'task' && taskId) return undefined;

  return {
    schemaVersion: CURRENT_TURN_VERSION,
    classification: raw.classification,
    sessionId: raw.sessionId,
    incarnationId: raw.incarnationId,
    startedAt: raw.startedAt,
    updatedAt: raw.updatedAt,
    taskIds,
    contributorIds,
    ...(turnId ? { turnId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(seriesId ? { seriesId } : {}),
    ...(inReplyTo ? { inReplyTo } : {}),
    ...(learningAnchorId && raw.classification !== 'task' ? { learningAnchorId } : {}),
  };
}

export function setNoCurrentTurn(sessionId: string): CurrentTurnState {
  return setCurrentTurn({ classification: 'no-turn', sessionId });
}
