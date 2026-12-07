import type { BeforeWakeHook, WakeObserverHook } from '../../../shared/contracts/host-hooks.js';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

import { chronicleDbPath } from '../db/connection.js';
import { runGroundingGate } from './chronicle-grounding.js';
import { apply as chronicleApply, type ChronicleApplyResult } from '../chronicle-writer.js';

export interface ChronicleTraceDeps {
  inDb: Database.Database;
  chronicleDbPath: string;
}

export type Actor = '对话官' | '编纂官' | '编纂官-cron-2h' | '编纂官-clarification-daily' | 'system';

export interface EmitTraceParams {
  sessionId: string;
  messageId: string;
  actor: Actor;
  groundingQuery: string;
  rawPrompt?: string;
  groundingEntityIds?: number[];
  groundingPayload?: string;
}

export function emitTraceBeforeWake(deps: ChronicleTraceDeps, params: EmitTraceParams): string {
  const turnId = randomUUID();

  try {
    deps.inDb.prepare('UPDATE messages_in SET turn_id = ? WHERE id = ?').run(turnId, params.messageId);
  } catch (err) {
    console.error('[trace] turn_id stamp failed:', err);
  }
  queueInFlightTrace(turnId, params);
  return turnId;
}

function queueInFlightTrace(turnId: string, params: EmitTraceParams): void {
  const groundingPayload = params.groundingPayload ?? '';
  const payload = {
    turn_id: turnId,
    session_id: params.sessionId,
    message_id_in: params.messageId,
    actor: params.actor,
    created_at: new Date().toISOString(),
    grounding_query: params.groundingQuery,
    grounding_entity_ids: JSON.stringify(params.groundingEntityIds ?? []),
    grounding_payload: groundingPayload,
    grounding_payload_bytes: groundingPayload ? Buffer.byteLength(groundingPayload, 'utf8') : 0,
    raw_prompt: params.rawPrompt ?? '',
  };

  void writeTraceStart(turnId, payload, params.actor).catch((err) => {
    console.error('[trace] insert-trace apply threw:', err);
  });
}

interface PendingTraceStart {
  readonly payload: Record<string, unknown>;
  readonly actor: string;
}

const pendingTraceStarts = new Map<string, PendingTraceStart>();

async function writeTraceStart(
  turnId: string,
  payload: Record<string, unknown>,
  actor: string,
): Promise<ChronicleApplyResult> {
  const result = await chronicleApply({ op: 'insert-trace', argv: [JSON.stringify(payload)], actor });
  if (!result.ok && result.failureClass === 'upstream-transient') {
    pendingTraceStarts.set(turnId, { payload, actor });
    console.error('[trace] insert-trace locked, kept for retry (%s): %s', result.code, result.error);
    return result;
  }
  pendingTraceStarts.delete(turnId);
  if (!result.ok) {
    console.error('[trace] insert-trace apply failed (%s): %s', result.code, result.error);
  }
  return result;
}

export async function flushPendingTraceStart(
  turnId: string,
): Promise<Extract<ChronicleApplyResult, { ok: false }> | null> {
  const pending = pendingTraceStarts.get(turnId);
  if (!pending) return null;
  const result = await writeTraceStart(turnId, pending.payload, pending.actor);
  return !result.ok && result.failureClass === 'upstream-transient' ? result : null;
}

export async function flushPendingTraceStarts(): Promise<void> {
  for (const turnId of [...pendingTraceStarts.keys()]) {
    const result = await flushPendingTraceStart(turnId);
    if (result) return;
  }
}

export function _resetPendingTraceStartsForTest(): void {
  pendingTraceStarts.clear();
}

export function deriveActor(kind: string | null, recurrence: string | null): Actor {
  if (kind === 'chat' || kind === 'chat-sdk') return '对话官';
  if (kind === 'task') {
    if (recurrence === '0 */2 * * *') return '编纂官-cron-2h';
    if (recurrence === '30 21 * * *') return '编纂官-clarification-daily';
    return '编纂官';
  }
  return 'system';
}

export function extractGroundingQuery(content: Record<string, unknown>, kind: string | null): string {
  const promptField = typeof content.prompt === 'string' ? content.prompt : null;
  const textField = typeof content.text === 'string' ? content.text : null;
  if (kind === 'task') {
    return promptField ?? textField ?? '';
  }
  return textField ?? promptField ?? '';
}

const CHRONICLE_TRACED_GROUPS: ReadonlySet<string> = new Set(['chronicle_agent', 'chronicle_compiler']);

const CHRONICLE_GROUNDING_LABEL = 'chronicle-grounding';

interface GroundingData {
  readonly query: string;
  readonly payload: string;
  readonly entityIds: number[];
}

export function chronicleGroundingHook(dbPath: () => string = chronicleDbPath): BeforeWakeHook {
  return {
    name: 'grounding',
    handle: (_entries, context) => {
      if (!context.target || !CHRONICLE_TRACED_GROUPS.has(context.agentGroupId)) return undefined;
      context.claimTurnId();
      const query = context.target.turnText();
      const { payload, entityIds } = runGroundingGate(query, dbPath());
      const data: GroundingData = { query, payload, entityIds };
      return [{ label: CHRONICLE_GROUNDING_LABEL, text: payload === '<grounded_facts/>' ? '' : payload, data }];
    },
  };
}

export const chronicleTraceObserver: WakeObserverHook = {
  name: 'trace',
  handle: (observation) => {
    const { target, turnId } = observation;
    if (!target || !turnId || !observation.turnIdAssigned) return;
    if (!CHRONICLE_TRACED_GROUPS.has(observation.agentGroupId)) return;
    const grounding = observation.entries.find((entry) => entry.label === CHRONICLE_GROUNDING_LABEL)?.data as
      GroundingData | undefined;
    queueInFlightTrace(turnId, {
      sessionId: observation.sessionId,
      messageId: target.messageId,
      actor: deriveActor(target.kind, target.recurrence),
      groundingQuery: grounding?.query ?? target.turnText(),
      groundingEntityIds: grounding?.entityIds ?? [],
      groundingPayload: grounding?.payload ?? '',
    });
  },
};
