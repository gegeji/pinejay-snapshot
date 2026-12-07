import type { Database } from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

import type { HostAgentCapabilities, SessionChatTurn } from '../../shared/contracts/host-capabilities.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { createAgentGroup, getAgentGroup } from '../../shared/db/agent-groups.js';
import {
  createMessagingGroup,
  createMessagingGroupAgent,
  getMessagingGroupAgentByPair,
  getMessagingGroupByPlatform,
  setMessagingGroupDisabledAt,
} from '../../shared/db/messaging-groups.js';
import { log } from '../../shared/log.js';
import type { ChronicleApplyInput, ChronicleApplyResult } from './chronicle-writer.js';
import {
  CHRONICLE_CHECK_ASSISTANT_GROUP_ID,
  CHRONICLE_GROUP_ACTORS,
  checkAssistantThread,
} from './db/access-policy.js';
import { requestRow } from './db/check-answers.js';
import { effectiveView } from './db/check-template-view.js';
import { checkViewCatalogue, checkViewContext } from './db/check-view-context.js';
import { checkAssistantLogs, type CheckAssistantLog, type CheckAssistantTurn } from './db/check-views.js';
import { ensureCheckAssistantConfig } from './fixed-group-config.js';
import type { SseMessage } from './panel/sse-hub.js';
import { CHECK_ASSISTANT_PLATFORM_ID } from './web/bootstrap.js';

export type CheckAssistantState = 'none' | 'standby' | 'starting' | 'online' | 'ended' | 'unavailable';

export interface CheckAssistantView {
  requestId: number;
  state: CheckAssistantState;
  model: string;
  working: boolean;
  turns: CheckAssistantTurn[];
  logs: CheckAssistantLog[];
}

export interface CheckAssistantSession {
  id: string;
  containerRunning: boolean;
}

export interface CheckAssistantDeps {
  readDb: () => Database;
  apply: (input: ChronicleApplyInput) => Promise<ChronicleApplyResult>;
  session: (threadId: string) => CheckAssistantSession | null;
  submit: (threadId: string, text: string) => Promise<string>;
  turns: (sessionId: string) => SessionChatTurn[];
  inboundStatus: (sessionId: string, messageId: string) => string;
  wake: (sessionId: string) => Promise<boolean>;
  close: (sessionId: string, reason: string) => void;
  broadcast: (threadId: string, message: SseMessage) => void;
  /** The assistant's working rules, read by the Host; the assistant has no file tools to read them itself. */
  rules: () => string;
  now?: () => number;
}

export const CHECK_ASSISTANT_MODEL_LABEL = 'Opus 5.5';
export const CONTEXT_HEADER = '【核对材料】';
const SAY_PREFIX = '补充：';
export const ASSISTANT_REPLY_TIMEOUT_MS = 5 * 60_000;
const OPEN = ['open', 'asked'];
const MODEL_ERROR = /^API Error:/;
const MAX_POINTS_CHARS = 1500;

interface Pending {
  messageId: string | null;
  text: string;
  sentAt: number;
  failed: string | null;
}

export class CheckAssistantUnavailableError extends Error {
  constructor(reason: string) {
    super(`CHECK_ASSISTANT_UNAVAILABLE: ${reason}`);
  }
}

function isOpen(db: Database, requestId: number): boolean {
  return OPEN.includes(requestRow(db, requestId).status);
}

export function lastUnanswered(turns: readonly SessionChatTurn[]): string | null {
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]!;
    if (t.role === 'assistant' && !MODEL_ERROR.test(t.text)) return null;
    if (t.role === 'user') return t.text;
  }
  return null;
}

export function visibleTurns(turns: readonly SessionChatTurn[]): CheckAssistantTurn[] {
  return turns
    .filter((t) => !(t.role === 'user' && t.text.startsWith(CONTEXT_HEADER)))
    .filter((t) => !(t.role === 'assistant' && MODEL_ERROR.test(t.text)))
    .map((t) => ({
      role: t.role,
      text: t.role === 'user' && t.text.startsWith(SAY_PREFIX) ? t.text.slice(SAY_PREFIX.length) : t.text,
      at: t.timestamp,
    }));
}

function earlierPoints(logs: readonly CheckAssistantLog[]): string | null {
  if (logs.length === 0) return null;
  const lines: string[] = [];
  for (const log of logs) {
    lines.push(`- ${log.endedAt}（${log.reason}）`);
    for (const t of log.turns.filter((x) => x.role === 'user')) lines.push(`  用户：${t.text}`);
    const last = [...log.turns].reverse().find((x) => x.role === 'assistant');
    if (last) lines.push(`  助手最后说：${last.text}`);
  }
  const text = lines.join('\n');
  return text.length > MAX_POINTS_CHARS ? `${text.slice(0, MAX_POINTS_CHARS)}…` : text;
}

/** Where the assistant's rules live in the checkout; the Host reads this file and puts it in the first message. */
export const CHECK_ASSISTANT_RULES_FILE = path.join('groups', CHRONICLE_CHECK_ASSISTANT_GROUP_ID, 'ASSIST.md');

export function readCheckAssistantRules(codeRoot: string): string {
  try {
    const text = fs.readFileSync(path.join(codeRoot, CHECK_ASSISTANT_RULES_FILE), 'utf8').trim();
    if (text) return text;
  } catch (err) {
    throw new CheckAssistantUnavailableError(
      `the assistant rules could not be read: ${(err as { code?: string }).code ?? 'error'}`,
    );
  }
  throw new CheckAssistantUnavailableError('the assistant rules file is empty');
}

export function contextMessage(db: Database, requestId: number, rules: string): string {
  const view = effectiveView(db, requestRow(db, requestId));
  const blocks = view.blocks.filter((b) => b.kind !== 'change-list');
  const points = earlierPoints(checkAssistantLogs(db, requestId));
  return [
    `${CONTEXT_HEADER}核对请求 #${requestId}。下面先是你的工作说明，再是这条请求的材料。读完用一两句话说你的判断，然后等页面上的动作。`,
    '',
    '## 工作说明',
    '',
    rules,
    '',
    '## 材料',
    '',
    checkViewCatalogue(db),
    '',
    checkViewContext(db, requestId),
    '',
    `### 页面现在的视图（${view.source === 'generated' ? '预生成' : '固定模板'}）`,
    JSON.stringify({ objectTitle: view.objectTitle, category: view.category, blocks }),
    ...(points ? ['', '### 之前和用户的对话要点（请求撤销后重开）', points] : []),
  ].join('\n');
}

export function createCheckAssistant(deps: CheckAssistantDeps) {
  const now = deps.now ?? (() => Date.now());
  const pending = new Map<number, Pending>();
  const opening = new Map<number, Promise<void>>();
  const ending = new Map<number, Promise<void>>();

  function inFlight(requestId: number, sessionId: string): { working: boolean; failed: string | null } {
    const p = pending.get(requestId);
    if (!p) return { working: false, failed: null };
    if (p.failed) return { working: false, failed: p.failed };
    const last = deps.turns(sessionId).at(-1);
    if (last?.role === 'assistant' && MODEL_ERROR.test(last.text))
      return { working: false, failed: last.text.slice(0, 200) };
    if (!p.messageId) return { working: true, failed: null };
    const status = deps.inboundStatus(sessionId, p.messageId);
    if (status === 'failed') return { working: false, failed: 'the assistant could not take the message' };
    if (status === 'completed') return { working: false, failed: null };
    if (now() - p.sentAt > ASSISTANT_REPLY_TIMEOUT_MS) return { working: false, failed: 'no answer in time' };
    return { working: true, failed: null };
  }

  function view(requestId: number): CheckAssistantView {
    const db = deps.readDb();
    const open = isOpen(db, requestId);
    const logs = checkAssistantLogs(db, requestId);
    const session = deps.session(checkAssistantThread(requestId));
    const base = { requestId, model: CHECK_ASSISTANT_MODEL_LABEL, logs };
    if (!session) {
      const failed = open && pending.get(requestId)?.failed;
      const state: CheckAssistantState = failed ? 'unavailable' : open ? 'none' : logs.length > 0 ? 'ended' : 'none';
      return { ...base, state, working: false, turns: [] };
    }
    const turns = visibleTurns(deps.turns(session.id));
    if (!open) {
      void end(requestId, '请求已在别处处理').catch(() => undefined);
      return { ...base, state: 'ended', working: false, turns };
    }
    const flight = inFlight(requestId, session.id);
    const state: CheckAssistantState = flight.failed
      ? 'unavailable'
      : session.containerRunning
        ? 'online'
        : flight.working
          ? 'starting'
          : 'standby';
    return { ...base, state, working: flight.working, turns };
  }

  function announce(requestId: number): void {
    try {
      deps.broadcast(checkAssistantThread(requestId), { event: 'check-assistant', state: view(requestId).state });
    } catch {}
  }

  async function send(requestId: number, text: string): Promise<void> {
    const entry: Pending = { messageId: null, text, sentAt: now(), failed: null };
    pending.set(requestId, entry);
    try {
      entry.messageId = await deps.submit(checkAssistantThread(requestId), text);
    } catch (err) {
      entry.failed = err instanceof Error ? err.message : String(err);
      announce(requestId);
      throw new CheckAssistantUnavailableError(entry.failed);
    }
    announce(requestId);
  }

  async function open(requestId: number): Promise<CheckAssistantView> {
    const db = deps.readDb();
    if (!isOpen(db, requestId)) return view(requestId);
    const running = opening.get(requestId);
    if (running) {
      await running.catch(() => undefined);
      return view(requestId);
    }
    const work = (async () => {
      const session = deps.session(checkAssistantThread(requestId));
      if (!session) {
        let rules: string;
        try {
          rules = deps.rules();
        } catch (err) {
          pending.set(requestId, {
            messageId: null,
            text: '',
            sentAt: now(),
            failed: err instanceof Error ? err.message : String(err),
          });
          announce(requestId);
          return;
        }
        await send(requestId, contextMessage(db, requestId, rules));
        return;
      }
      if (session.containerRunning) return;
      const woke = await deps.wake(session.id).catch(() => false);
      if (!woke) {
        const prior = pending.get(requestId);
        pending.set(requestId, {
          messageId: prior?.messageId ?? null,
          text: prior?.text ?? '',
          sentAt: now(),
          failed: 'the container did not start',
        });
      }
      announce(requestId);
    })();
    opening.set(requestId, work);
    try {
      await work.catch(() => undefined);
    } finally {
      opening.delete(requestId);
    }
    return view(requestId);
  }

  async function say(requestId: number, text: string, typed?: string): Promise<CheckAssistantView> {
    const db = deps.readDb();
    if (!isOpen(db, requestId)) throw new Error('CHECK_ALREADY_HANDLED');
    if (!deps.session(checkAssistantThread(requestId))) {
      await open(requestId);
      const started = pending.get(requestId);
      if (started?.failed) throw new CheckAssistantUnavailableError(started.failed);
    }
    const session = deps.session(checkAssistantThread(requestId));
    if (!session) throw new CheckAssistantUnavailableError('no session to talk to');
    if (typed?.trim()) {
      const kept = await deps.apply({
        op: 'record-check-assistant-said',
        actor: 'host-check-assistant',
        argv: [String(requestId), session.id, typed.trim()],
      });
      if (!kept.ok) throw new Error(kept.error);
    }
    await send(requestId, text);
    return view(requestId);
  }

  async function retry(requestId: number): Promise<CheckAssistantView> {
    const p = pending.get(requestId);
    pending.delete(requestId);
    const session = deps.session(checkAssistantThread(requestId));
    if (!session) return open(requestId);
    if (p && p.messageId === null && p.text) {
      await send(requestId, p.text).catch(() => undefined);
      return view(requestId);
    }
    const queued = p?.messageId ? deps.inboundStatus(session.id, p.messageId) : null;
    if ((queued === 'pending' || queued === 'processing') && now() - p!.sentAt <= ASSISTANT_REPLY_TIMEOUT_MS)
      return open(requestId);
    const unanswered = lastUnanswered(deps.turns(session.id));
    if (!unanswered) return open(requestId);
    await send(requestId, unanswered).catch(() => undefined);
    return view(requestId);
  }

  async function end(requestId: number, given?: string): Promise<void> {
    const running = ending.get(requestId);
    if (running) return running;
    const work = (async () => {
      const session = deps.session(checkAssistantThread(requestId));
      if (!session) return;
      const status = requestRow(deps.readDb(), requestId).status;
      const reason = given ?? (status === 'user_unknown' ? '标为不清楚' : '确认写入');
      const turns = visibleTurns(deps.turns(session.id));
      const recorded = await deps.apply({
        op: 'record-check-assistant-log',
        actor: 'host-check-assistant',
        argv: [String(requestId), session.id, reason, JSON.stringify(turns)],
      });
      if (!recorded.ok) throw new Error(recorded.error);
      deps.close(session.id, `check request #${requestId}: ${reason}`);
      pending.delete(requestId);
      deps.broadcast(checkAssistantThread(requestId), { event: 'check-assistant', state: 'ended' });
    })();
    ending.set(requestId, work);
    try {
      await work;
    } finally {
      ending.delete(requestId);
    }
  }

  function viewChanged(requestId: number): void {
    deps.broadcast(checkAssistantThread(requestId), { event: 'check-view' });
  }

  return { view, open, say, retry, end, viewChanged };
}

export type CheckAssistant = ReturnType<typeof createCheckAssistant>;

export function bootstrapCheckAssistant(agent: Pick<HostAgentCapabilities, 'initGroupFolder'>): void {
  const now = new Date().toISOString();
  const name = CHRONICLE_GROUP_ACTORS[CHRONICLE_CHECK_ASSISTANT_GROUP_ID]!;
  const agRow = {
    id: CHRONICLE_CHECK_ASSISTANT_GROUP_ID,
    name,
    folder: CHRONICLE_CHECK_ASSISTANT_GROUP_ID,
    created_at: now,
  };
  const ag = getAgentGroup(CHRONICLE_CHECK_ASSISTANT_GROUP_ID);
  if (!ag) {
    createAgentGroup(agRow);
    log.info('check assistant: created agent group', { id: CHRONICLE_CHECK_ASSISTANT_GROUP_ID });
  }
  const written = ensureCheckAssistantConfig(CHRONICLE_CHECK_ASSISTANT_GROUP_ID, name);
  if (written.length > 0) log.info('check assistant configuration written', { written });
  agent.initGroupFolder(ag ?? agRow);

  const existing = getMessagingGroupByPlatform('web', CHECK_ASSISTANT_PLATFORM_ID);
  const mg = existing ?? {
    id: newId('mg'),
    channel_type: 'web',
    platform_id: CHECK_ASSISTANT_PLATFORM_ID,
    name: name as string | null,
    is_group: 0,
    unknown_sender_policy: 'public' as const,
    created_at: now,
  };
  if (!existing) createMessagingGroup(mg);
  if (existing?.disabled_at) setMessagingGroupDisabledAt(existing.id, null);
  if (!getMessagingGroupAgentByPair(mg.id, CHRONICLE_CHECK_ASSISTANT_GROUP_ID))
    createMessagingGroupAgent({
      id: newId('mga'),
      messaging_group_id: mg.id,
      agent_group_id: CHRONICLE_CHECK_ASSISTANT_GROUP_ID,
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'per-thread',
      priority: 0,
      created_at: now,
    });
}
