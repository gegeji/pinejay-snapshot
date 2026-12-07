import { randomUUID } from 'node:crypto';

import type Database from 'better-sqlite3';

import type {
  BeforeWakeContext,
  WakeContextEntry,
  WakeObservation,
  WakeReason,
  WakeTarget,
} from '../../shared/contracts/host-hooks.js';
import { wakeContainer } from './container-runner.js';
import { log } from '../../shared/log.js';
import { openInboundDb } from '../session/session-manager.js';
import type { Session } from '../../shared/types.js';

export interface WakeHooks {
  beforeWake(context: BeforeWakeContext): Promise<readonly WakeContextEntry[]>;
  observe(observation: WakeObservation): Promise<void>;
}

const NO_HOOKS: WakeHooks = Object.freeze({
  beforeWake: async () => Object.freeze([]),
  observe: async () => undefined,
});

let wakeHooks: WakeHooks = NO_HOOKS;

export function installWakeHooks(hooks: WakeHooks): void {
  wakeHooks = hooks;
}

export function _testOnly_resetWakeHooks(): void {
  wakeHooks = NO_HOOKS;
}

export interface WakeRequest {
  readonly messageId?: string;
  readonly turnText?: () => string;
  readonly wake?: false;
}

interface TargetRow {
  id: string;
  kind: string;
  recurrence: string | null;
  content: string;
  platform_id: string | null;
  channel_type: string | null;
  thread_id: string | null;
  turn_id: string | null;
  has_turn_context: 0 | 1;
}

const TARGET_COLUMNS =
  'id, kind, recurrence, content, platform_id, channel_type, thread_id, turn_id, system_prompt_addendum IS NOT NULL AS has_turn_context';

function readTarget(db: Database.Database, messageId: string | undefined): TargetRow | undefined {
  if (messageId) {
    const named = db
      .prepare(`SELECT ${TARGET_COLUMNS} FROM messages_in WHERE id = ? AND status = 'pending'`)
      .get(messageId) as TargetRow | undefined;
    if (named) return named;
  }
  return db
    .prepare(
      `SELECT ${TARGET_COLUMNS} FROM messages_in
        WHERE status = 'pending'
          AND trigger = 1
          AND (process_after IS NULL OR datetime(process_after) <= datetime('now'))
        ORDER BY seq DESC
        LIMIT 1`,
    )
    .get() as TargetRow | undefined;
}

function storedTurnText(content: string, kind: string): string {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    const prompt = typeof parsed.prompt === 'string' ? parsed.prompt : null;
    const text = typeof parsed.text === 'string' ? parsed.text : null;
    return (kind === 'task' ? (prompt ?? text) : (text ?? prompt)) ?? '';
  } catch {
    return content;
  }
}

function toTarget(row: TargetRow, turnText: (() => string) | undefined): WakeTarget {
  let text: string | undefined;
  return Object.freeze({
    messageId: row.id,
    kind: row.kind,
    recurrence: row.recurrence,
    content: row.content,
    route: Object.freeze({ platformId: row.platform_id, channelType: row.channel_type, threadId: row.thread_id }),
    turnText: () => (text ??= turnText ? turnText() : storedTurnText(row.content, row.kind)),
  });
}

function composeTurnContext(entries: readonly WakeContextEntry[]): string | null {
  const blocks = entries.map((entry) => entry.text.trim()).filter((text) => text.length > 0);
  return blocks.length > 0 ? blocks.join('\n\n') : null;
}

export async function requestWake(session: Session, reason: WakeReason, request: WakeRequest = {}): Promise<boolean> {
  let row: TargetRow | undefined;
  const db = openInboundDb(session.agent_group_id, session.id);
  try {
    row = readTarget(db, request.messageId);
  } finally {
    db.close();
  }
  const target = row ? toTarget(row, request.turnText) : null;
  let turnId: string | null = row?.turn_id ?? (target ? randomUUID() : null);
  const claimed = target !== null;
  const context: BeforeWakeContext = Object.freeze({
    agentGroupId: session.agent_group_id,
    sessionId: session.id,
    reason,
    messageIds: target ? [target.messageId] : [],
    target,
    claimTurnId: () => {
      return target ? turnId : null;
    },
  });

  let entries: readonly WakeContextEntry[] = [];
  let chainRan = false;
  try {
    entries = await wakeHooks.beforeWake(context);
    chainRan = true;
  } catch (err) {
    log.warn('before_wake chain failed; waking without turn context', { sessionId: session.id, reason, err });
  }

  const turnContext = composeTurnContext(entries);
  const replaceContext = turnContext !== null || (chainRan && row?.has_turn_context === 1);
  if (target && (replaceContext || (claimed && !row?.turn_id))) {
    const write = openInboundDb(session.agent_group_id, session.id);
    try {
      if (replaceContext) {
        write
          .prepare('UPDATE messages_in SET system_prompt_addendum = ? WHERE id = ?')
          .run(turnContext, target.messageId);
      }
      if (claimed && turnId) {
        write
          .prepare('UPDATE messages_in SET turn_id = ? WHERE id = ? AND turn_id IS NULL')
          .run(turnId, target.messageId);
        turnId =
          (
            write.prepare('SELECT turn_id FROM messages_in WHERE id = ?').get(target.messageId) as
              { turn_id: string | null } | undefined
          )?.turn_id ?? turnId;
      }
    } catch (err) {
      log.warn('Failed to write turn context; waking without it', { sessionId: session.id, reason, err });
    } finally {
      write.close();
    }
  }

  try {
    await wakeHooks.observe(
      Object.freeze({
        agentGroupId: session.agent_group_id,
        sessionId: session.id,
        reason,
        target,
        turnId: claimed ? turnId : (row?.turn_id ?? null),
        turnIdAssigned: claimed && !row?.turn_id,
        entries,
      }),
    );
  } catch (err) {
    log.warn('wake observers failed', { sessionId: session.id, reason, err });
  }

  if (request.wake === false) return false;
  return wakeContainer(session);
}
