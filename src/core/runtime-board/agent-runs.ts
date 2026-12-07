import fs from 'node:fs';

import Database from 'better-sqlite3';

import { TIMEZONE } from '../../shared/config.js';
import {
  SOUL_WAKE_SOURCES,
  type AgentRunRow,
  type AgentRunSegment,
  type AgentRunSourceKind,
  type AgentRunStatus,
  type AgentRunsResponse,
  type SoulJudgement,
  type SoulWakeRun,
  type SoulWakeSource,
  type SoulWakeSourceEntry,
} from '../../shared/contracts/shared/agent-runs-wire.js';
import { startOfLocalDay } from '../../shared/contracts/shared/timezone.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getDb } from '../../shared/db/connection.js';
import { getLogicalChannel } from '../../shared/db/logical-channels.js';
import { getMessagingGroup } from '../../shared/db/messaging-groups.js';
import { RUNTIME_EVENTS_RETENTION_DAYS } from '../../shared/db/runtime-events.js';
import { getContainerState } from '../../shared/db/session-db.js';
import { getSessionsByAgentGroup } from '../../shared/db/sessions.js';
import { getTopicTitle } from '../../shared/db/telegram-topic-titles.js';
import type { Session } from '../../shared/types.js';
import { isLegitimateDbMissing } from '../../shared/util/legitimate-missing.js';
import { inboundDbPath, outboundDbPath } from '../session/session-manager.js';
import { InvalidQueryError } from './http-errors.js';
import { channelTypeOf, sessionNameOf, topicNameOf } from './session-naming.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const SOUL_GROUP_ID = 'soul_agent';
const SOUL_DAILY_LIMIT = 5;
const BACKGROUND_SOURCE = 'background';
const ISOLATED_THREAD_PREFIX = 'auditor:';

const EVENT_KINDS = [
  'task.outcome',
  'schedule.task-failed-after-max-retries',
  'soul.wake',
  'soul.wake-failed',
  'soul.judgement',
  'soul.mail-wake',
  'soul.mail-wake-failed',
] as const;

const SEGMENTS: readonly AgentRunSegment[] = ['all', 'failed', 'running', 'sent', 'not-sent'];

export class AgentRunsGroupNotFoundError extends Error {
  constructor(readonly agentGroupId: string) {
    super(`agent group ${agentGroupId} not found`);
    this.name = 'AgentRunsGroupNotFoundError';
  }
}

export interface AgentRunsOptions {
  now?: number;
  timezone?: string;
  inboundPathFor?: (agentGroupId: string, sessionId: string) => string;
  outboundPathFor?: (agentGroupId: string, sessionId: string) => string;
}

type SessionKind = 'conversation' | 'isolated' | 'backend';

interface EventRow {
  kind: (typeof EVENT_KINDS)[number];
  occurred_at: string;
  session_id: string | null;
  task_id: string | null;
  detail_json: string;
}

interface UsageRow {
  session_id: string;
  turn_id: string | null;
  created_at: string;
  cost_usd: number | null;
  cost_estimated: number;
}

interface InboundRow {
  id: string;
  kind: string;
  status: string | null;
  timestamp: string;
  process_after: string | null;
  recurrence: string | null;
  series_id: string | null;
  turn_id: string | null;
  content: string;
}

type SoulSettle =
  | {
      kind: 'wake';
      sources: SoulWakeSourceEntry[];
      decision: 'sent' | 'not-sent';
      judgement: SoulJudgement | null;
      sent: number;
    }
  | { kind: 'failed'; sources: SoulWakeSourceEntry[]; sent: number; reason: string };

interface TaskDraft {
  sessionId: string;
  taskId: string;
  seriesId: string | null;
  firstEventAt: number;
  lastEventAt: number;
  outcome: { status: AgentRunStatus; durationMs: number | null; at: number } | null;
  failureReason: string | null;
  soulSettle: SoulSettle | null;
  judgement: SoulJudgement | null;
  soulEvent: boolean;
  row: InboundRow | null;
  running: { since: number | null } | null;
}

interface SessionRead {
  rows: Map<string, InboundRow>;
  processing: Map<string, string>;
  currentTool: string | null;
}

function parseTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = /[zZ]$|[+-]\d\d:?\d\d$/.test(value) ? Date.parse(value) : Date.parse(`${value.replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? ms : null;
}

const iso = (ms: number) => new Date(ms).toISOString();

function parseObject(json: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

function sourceEntries(value: unknown): SoulWakeSourceEntry[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): SoulWakeSourceEntry[] => {
    const e = entry as Partial<SoulWakeSourceEntry> | null;
    if (!e || !SOUL_WAKE_SOURCES.includes(e.source as SoulWakeSource)) return [];
    const origins = e.origins && typeof e.origins === 'object' ? e.origins : {};
    return [{ source: e.source as SoulWakeSource, count: num(e.count), origins }];
  });
}

function judgementOf(value: unknown): SoulJudgement | null {
  const j = value as Partial<SoulJudgement> | null;
  if (!j || typeof j !== 'object' || (j.decision !== 'sent' && j.decision !== 'not-sent')) return null;
  return {
    decision: j.decision,
    reason: j.reason ?? (j.decision === 'sent' ? 'sent' : 'not-urgent'),
    note: typeof j.note === 'string' ? j.note : '',
    basis: Array.isArray(j.basis) ? j.basis : [],
    read: j.read && typeof j.read === 'object' ? j.read : {},
    calls: Array.isArray(j.calls) ? j.calls : [],
  };
}

function outcomeStatus(value: unknown): AgentRunStatus {
  if (value === 'completed') return 'succeeded';
  if (value === 'failed' || value === 'cancelled') return value;
  return 'unknown';
}

function parseLimit(raw: string | null): number {
  if (raw === null || raw === '') return DEFAULT_LIMIT;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new InvalidQueryError("'limit' must be a positive integer");
  return Math.min(Number(raw), MAX_LIMIT);
}

function encodeCursor(row: AgentRunRow): string {
  return Buffer.from(`${row.startedAt}|${row.id}`, 'utf8').toString('base64url');
}

function decodeCursor(raw: string): { startedAt: string; id: string } {
  const text = Buffer.from(raw, 'base64url').toString('utf8');
  const bar = text.indexOf('|');
  const startedAt = bar > 0 ? text.slice(0, bar) : '';
  if (parseTime(startedAt) === null || bar === text.length - 1) throw new InvalidQueryError("'before' is not a cursor");
  return { startedAt, id: text.slice(bar + 1) };
}

function compareRows(a: { startedAt: string; id: string }, b: { startedAt: string; id: string }): number {
  if (a.startedAt !== b.startedAt) return a.startedAt < b.startedAt ? 1 : -1;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

function taskTitle(row: InboundRow | null): string | null {
  if (!row) return null;
  const meta = parseObject(row.content).task_meta as Record<string, unknown> | undefined;
  return str(meta?.title);
}

function readEvents(agentGroupId: string, since: string): EventRow[] {
  return getDb()
    .prepare(
      `SELECT kind, occurred_at, session_id, task_id, detail_json FROM runtime_events
        WHERE agent_group_id = ? AND occurred_at >= ?
          AND kind IN (${EVENT_KINDS.map(() => '?').join(',')})
        ORDER BY occurred_at ASC, id ASC`,
    )
    .all(agentGroupId, since, ...EVENT_KINDS) as EventRow[];
}

function readUsage(agentGroupId: string, since: string): UsageRow[] {
  return getDb()
    .prepare(
      `SELECT session_id, turn_id, created_at, cost_usd, cost_estimated FROM usage_turns
        WHERE agent_group_id = ? AND created_at >= ?
        ORDER BY created_at ASC, id ASC`,
    )
    .all(agentGroupId, since) as UsageRow[];
}

function readInbound(dbPath: string, ids: string[], active: boolean): Map<string, InboundRow> {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const where = [
      ...(ids.length > 0 ? [`id IN (${ids.map(() => '?').join(',')})`] : []),
      ...(active ? ["(kind = 'task' AND status IN ('pending', 'processing'))"] : []),
    ];
    if (where.length === 0) return new Map();
    const rows = db
      .prepare(
        `SELECT id, kind, status, timestamp, process_after, recurrence, series_id, turn_id, content
           FROM messages_in WHERE ${where.join(' OR ')}`,
      )
      .all(...ids) as InboundRow[];
    return new Map(rows.map((row) => [row.id, row]));
  } finally {
    db.close();
  }
}

function readOutbound(dbPath: string): { processing: Map<string, string>; currentTool: string | null } {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    let processing = new Map<string, string>();
    try {
      const rows = db
        .prepare(`SELECT message_id, status_changed FROM processing_ack WHERE status = 'processing'`)
        .all() as Array<{ message_id: string; status_changed: string }>;
      processing = new Map(rows.map((row) => [row.message_id, row.status_changed]));
    } catch (err) {
      if (!(err instanceof Error && /no such table/i.test(err.message))) throw err;
    }
    const state = getContainerState(db);
    if (state.err) throw state.err;
    return { processing, currentTool: state.value?.current_tool ?? null };
  } finally {
    db.close();
  }
}

export function queryAgentRuns(
  agentGroupId: string,
  params: URLSearchParams,
  options: AgentRunsOptions = {},
): AgentRunsResponse {
  const group = getAgentGroup(agentGroupId);
  if (!group) throw new AgentRunsGroupNotFoundError(agentGroupId);
  const isSoul = agentGroupId === SOUL_GROUP_ID;

  const segment = (params.get('segment') || 'all') as AgentRunSegment;
  if (!SEGMENTS.includes(segment)) throw new InvalidQueryError(`'segment' must be one of ${SEGMENTS.join(', ')}`);
  if (!isSoul && (segment === 'sent' || segment === 'not-sent')) {
    throw new InvalidQueryError(`'segment=${segment}' applies only to Soul`);
  }
  const sourceFilter = params.get('source') || null;
  if (isSoul && sourceFilter !== null && !SOUL_WAKE_SOURCES.includes(sourceFilter as SoulWakeSource)) {
    throw new InvalidQueryError(`'source' must be one of ${SOUL_WAKE_SOURCES.join(', ')}`);
  }
  const beforeRaw = params.get('before');
  const before = beforeRaw ? decodeCursor(beforeRaw) : null;
  const limit = parseLimit(params.get('limit'));

  const now = options.now ?? Date.now();
  const since = iso(now - RUNTIME_EVENTS_RETENTION_DAYS * DAY_MS);
  const inboundPathFor = options.inboundPathFor ?? inboundDbPath;
  const outboundPathFor = options.outboundPathFor ?? outboundDbPath;
  const readErrors: AgentRunsResponse['readErrors'] = [];

  const sessions = new Map(getSessionsByAgentGroup(agentGroupId).map((s) => [s.id, s]));
  const channelTypes = new Map<string, string | null>();
  const kindOf = (session: Session | undefined): SessionKind => {
    if (!session) return 'backend';
    if (session.thread_id?.startsWith(ISOLATED_THREAD_PREFIX)) return 'isolated';
    const mgId = session.messaging_group_id;
    if (mgId && !channelTypes.has(mgId)) channelTypes.set(mgId, getMessagingGroup(mgId)?.channel_type ?? null);
    const type = channelTypeOf(session, mgId ? channelTypes.get(mgId) : null);
    return type === null && !session.logical_channel_id ? 'backend' : 'conversation';
  };
  const runKeyOf = (session: Session | undefined): string | null =>
    session?.thread_id?.startsWith(ISOLATED_THREAD_PREFIX)
      ? session.thread_id.slice(ISOLATED_THREAD_PREFIX.length) || null
      : null;
  const conversationName = (session: Session): string =>
    topicNameOf(session, (threadId) => getTopicTitle(threadId)) ??
    sessionNameOf(
      session,
      session.logical_channel_id ? getLogicalChannel(session.logical_channel_id)?.name : undefined,
      group.name,
    );

  const drafts = new Map<string, TaskDraft>();
  const draftFor = (sessionId: string, taskId: string, at: number): TaskDraft => {
    const key = `${sessionId}/${taskId}`;
    let draft = drafts.get(key);
    if (!draft) {
      draft = {
        sessionId,
        taskId,
        seriesId: null,
        firstEventAt: at,
        lastEventAt: at,
        outcome: null,
        failureReason: null,
        soulSettle: null,
        judgement: null,
        soulEvent: false,
        row: null,
        running: null,
      };
      drafts.set(key, draft);
    }
    draft.firstEventAt = Math.min(draft.firstEventAt, at);
    draft.lastEventAt = Math.max(draft.lastEventAt, at);
    return draft;
  };
  let sentToday = 0;
  const dayStart = isSoul ? parseTime(startOfLocalDay(new Date(now), options.timezone ?? TIMEZONE)) : null;
  for (const event of readEvents(agentGroupId, since)) {
    const at = parseTime(event.occurred_at);
    if (at === null) continue;
    const detail = parseObject(event.detail_json);
    if (isSoul && dayStart !== null && at >= dayStart && event.kind.startsWith('soul.') && 'sent' in detail) {
      sentToday += num(detail.sent);
    }
    const taskId = event.kind === 'schedule.task-failed-after-max-retries' ? str(detail.messageId) : event.task_id;
    if (!event.session_id || !taskId) continue;
    const draft = draftFor(event.session_id, taskId, at);
    switch (event.kind) {
      case 'task.outcome':
        draft.seriesId = str(detail.seriesId) ?? draft.seriesId;
        draft.outcome = {
          status: outcomeStatus(detail.outcomeStatus),
          durationMs: typeof detail.durationMs === 'number' ? detail.durationMs : null,
          at,
        };
        break;
      case 'schedule.task-failed-after-max-retries':
        draft.failureReason = str(detail.reason) ?? 'failed';
        break;
      case 'soul.judgement':
        draft.soulEvent = true;
        draft.judgement = judgementOf(detail.judgement) ?? draft.judgement;
        break;
      case 'soul.wake':
        draft.soulEvent = true;
        draft.soulSettle = {
          kind: 'wake',
          sources: sourceEntries(detail.sources),
          decision: detail.decision === 'sent' ? 'sent' : 'not-sent',
          judgement: judgementOf(detail.judgement),
          sent: num(detail.sent),
        };
        break;
      case 'soul.wake-failed':
        draft.soulEvent = true;
        draft.soulSettle = {
          kind: 'failed',
          sources: sourceEntries(detail.sources),
          sent: num(detail.sent),
          reason: str(detail.error) ?? str(detail.reason) ?? 'failed',
        };
        break;
      case 'soul.mail-wake':
        draft.soulEvent = true;
        draft.soulSettle = {
          kind: 'wake',
          sources: [{ source: 'mail', count: num(detail.emails), origins: {} }],
          decision: num(detail.sent) > 0 ? 'sent' : 'not-sent',
          judgement: null,
          sent: num(detail.sent),
        };
        break;
      case 'soul.mail-wake-failed':
        draft.soulEvent = true;
        draft.soulSettle = {
          kind: 'failed',
          sources: [{ source: 'mail', count: num(detail.emails), origins: {} }],
          sent: num(detail.sent),
          reason: str(detail.error) ?? str(detail.reason) ?? 'failed',
        };
        break;
    }
  }

  const idsBySession = new Map<string, string[]>();
  for (const draft of drafts.values()) {
    const list = idsBySession.get(draft.sessionId) ?? [];
    list.push(draft.taskId);
    idsBySession.set(draft.sessionId, list);
  }
  const reads = new Map<string, SessionRead>();
  for (const session of sessions.values()) {
    const active = session.status === 'active';
    const ids = idsBySession.get(session.id) ?? [];
    if (!active && ids.length === 0) continue;
    const inPath = inboundPathFor(agentGroupId, session.id);
    if (!fs.existsSync(inPath)) continue;
    const read: SessionRead = { rows: new Map(), processing: new Map(), currentTool: null };
    try {
      read.rows = readInbound(inPath, ids, active);
    } catch (err) {
      if (!isLegitimateDbMissing(err)) {
        readErrors.push({ source: `inbound:${session.id}`, message: err instanceof Error ? err.message : String(err) });
      }
    }
    if (active) {
      const outPath = outboundPathFor(agentGroupId, session.id);
      if (fs.existsSync(outPath)) {
        try {
          Object.assign(read, readOutbound(outPath));
        } catch (err) {
          if (!isLegitimateDbMissing(err)) {
            readErrors.push({
              source: `outbound:${session.id}`,
              message: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    }
    reads.set(session.id, read);
  }

  const sessionFailures = new Map<string, string>();
  let nextScheduled: AgentRunsResponse['nextScheduled'] = null;
  for (const [sessionId, read] of reads) {
    for (const row of read.rows.values()) {
      const draft = drafts.get(`${sessionId}/${row.id}`);
      if (row.kind !== 'task') {
        if (draft) {
          if (draft.failureReason) sessionFailures.set(sessionId, draft.failureReason);
          drafts.delete(`${sessionId}/${row.id}`);
        }
        continue;
      }
      const processingSince = read.processing.get(row.id);
      if (processingSince !== undefined || row.status === 'processing') {
        const since = parseTime(processingSince) ?? parseTime(row.process_after) ?? parseTime(row.timestamp) ?? now;
        const running = draft ?? draftFor(sessionId, row.id, since);
        running.running = { since };
        running.row = row;
        continue;
      }
      if (draft) {
        draft.row = row;
        continue;
      }
      if (row.status === 'pending' && row.recurrence && row.process_after) {
        const at = parseTime(row.process_after);
        if (at !== null && (nextScheduled === null || at < Date.parse(nextScheduled.at))) {
          nextScheduled = { title: taskTitle(row), at: iso(at) };
        }
      }
    }
  }

  const usageBySession = new Map<string, UsageRow[]>();
  for (const row of readUsage(agentGroupId, since)) {
    const list = usageBySession.get(row.session_id) ?? [];
    list.push(row);
    usageBySession.set(row.session_id, list);
  }
  const tasksPerSession = new Map<string, number>();
  for (const draft of drafts.values()) {
    tasksPerSession.set(draft.sessionId, (tasksPerSession.get(draft.sessionId) ?? 0) + 1);
  }
  const usageTotals = (rows: UsageRow[]) => {
    let cost: number | null = null;
    let estimated = false;
    for (const row of rows) {
      if (row.cost_usd !== null) cost = (cost ?? 0) + row.cost_usd;
      if (row.cost_estimated === 1) estimated = true;
    }
    const times = rows.map((row) => parseTime(row.created_at)).filter((t): t is number => t !== null);
    return {
      turns: rows.length,
      costUsd: cost,
      costEstimated: estimated,
      first: times.length > 0 ? Math.min(...times) : null,
      last: times.length > 0 ? Math.max(...times) : null,
    };
  };

  const seriesTitles = new Map<string, string>();
  for (const draft of drafts.values()) {
    const seriesId = draft.seriesId ?? draft.row?.series_id ?? null;
    const title = taskTitle(draft.row);
    if (seriesId && title && !seriesTitles.has(seriesId)) seriesTitles.set(seriesId, title);
  }

  const rows: AgentRunRow[] = [];
  for (const draft of drafts.values()) {
    const session = sessions.get(draft.sessionId);
    const sessionKind = kindOf(session);
    const read = reads.get(draft.sessionId);
    const seriesId = draft.seriesId ?? draft.row?.series_id ?? null;
    const isolatedAlone = sessionKind === 'isolated' && tasksPerSession.get(draft.sessionId) === 1;
    const sessionUsage = usageBySession.get(draft.sessionId) ?? [];
    const turnId = draft.row?.turn_id ?? null;
    const usage = usageTotals(
      isolatedAlone ? sessionUsage : turnId ? sessionUsage.filter((row) => row.turn_id === turnId) : [],
    );

    const soulRun = isSoul && (draft.soulEvent || sessionKind === 'isolated');
    let kind: AgentRunSourceKind;
    if (soulRun) kind = 'soul-wake';
    else if (sessionKind === 'conversation') kind = 'from-conversation';
    else if (draft.row?.recurrence || (seriesId !== null && seriesId !== draft.taskId)) kind = 'scheduled';
    else kind = 'one-off';

    let status: AgentRunStatus;
    let failureReason: string | null = null;
    if (draft.running) status = 'running';
    else if (draft.failureReason) {
      status = 'failed';
      failureReason = draft.failureReason;
    } else if (draft.soulSettle?.kind === 'failed') {
      status = 'failed';
      failureReason = draft.soulSettle.reason;
    } else if (draft.outcome) status = draft.outcome.status;
    else status = draft.soulSettle ? 'succeeded' : 'unknown';

    const outcomeStart =
      draft.outcome && draft.outcome.durationMs !== null ? draft.outcome.at - draft.outcome.durationMs : null;
    const startMs =
      draft.running?.since ?? outcomeStart ?? usage.first ?? parseTime(draft.row?.process_after) ?? draft.firstEventAt;
    const endMs = draft.running ? null : draft.lastEventAt;

    let soul: SoulWakeRun | null = null;
    if (soulRun) {
      const settle = draft.soulSettle;
      soul = {
        sources: settle?.sources ?? [],
        decision: settle ? (settle.kind === 'failed' ? 'failed' : settle.decision) : null,
        judgement: (settle?.kind === 'wake' ? settle.judgement : null) ?? draft.judgement,
        sent: settle?.sent ?? 0,
        failureReason: settle?.kind === 'failed' ? settle.reason : null,
      };
    }

    rows.push({
      id: `${draft.sessionId}/${draft.taskId}`,
      sessionId: draft.sessionId,
      taskId: draft.taskId,
      seriesId,
      startedAt: iso(startMs),
      endedAt: endMs === null ? null : iso(endMs),
      source: {
        kind,
        title:
          taskTitle(draft.row) ??
          (seriesId ? seriesTitles.get(seriesId) : undefined) ??
          runKeyOf(session) ??
          draft.taskId,
        fromSessionId: kind === 'from-conversation' ? draft.sessionId : null,
        fromSessionName: kind === 'from-conversation' && session ? conversationName(session) : null,
      },
      status,
      failureReason,
      currentStep: draft.running ? (read?.currentTool ?? null) : null,
      turns: usage.turns,
      durationMs: draft.outcome?.durationMs ?? (endMs === null ? null : endMs - startMs),
      costUsd: usage.costUsd,
      costEstimated: usage.costEstimated,
      soul,
    });
  }

  for (const session of sessions.values()) {
    const sessionKind = kindOf(session);
    if (sessionKind === 'conversation' || tasksPerSession.has(session.id)) continue;
    const usage = usageTotals(usageBySession.get(session.id) ?? []);
    const read = reads.get(session.id);
    const processingSince =
      read && read.processing.size > 0
        ? Math.min(...[...read.processing.values()].map((v) => parseTime(v) ?? now))
        : null;
    if (usage.turns === 0 && processingSince === null) continue;
    const running = processingSince !== null;
    const startMs = usage.first ?? processingSince ?? now;
    const endMs = running ? null : (usage.last ?? startMs);
    const failure = sessionFailures.get(session.id) ?? null;
    rows.push({
      id: session.id,
      sessionId: session.id,
      taskId: null,
      seriesId: null,
      startedAt: iso(startMs),
      endedAt: endMs === null ? null : iso(endMs),
      source: { kind: 'background', title: runKeyOf(session), fromSessionId: null, fromSessionName: null },
      status: running ? 'running' : failure ? 'failed' : 'succeeded',
      failureReason: running ? null : failure,
      currentStep: running ? (read?.currentTool ?? null) : null,
      turns: usage.turns,
      durationMs: endMs === null || sessionKind === 'backend' ? null : endMs - startMs,
      costUsd: usage.costUsd,
      costEstimated: usage.costEstimated,
      soul: null,
    });
  }
  rows.sort(compareRows);

  const inSegment = (row: AgentRunRow, seg: AgentRunSegment): boolean => {
    switch (seg) {
      case 'all':
        return true;
      case 'failed':
        return row.status === 'failed';
      case 'running':
        return row.status === 'running';
      case 'sent':
        return row.soul?.decision === 'sent';
      case 'not-sent':
        return row.soul?.decision === 'not-sent';
    }
  };
  const segments: AgentRunSegment[] = isSoul
    ? ['all', 'sent', 'not-sent', 'failed', 'running']
    : ['all', 'failed', 'running'];
  const counts: AgentRunsResponse['counts'] = {};
  for (const seg of segments) counts[seg] = rows.filter((row) => inSegment(row, seg)).length;

  const seriesKey = (row: AgentRunRow): string => row.seriesId ?? row.taskId ?? BACKGROUND_SOURCE;
  const matchesSource = (row: AgentRunRow): boolean =>
    sourceFilter === null ||
    (isSoul
      ? (row.soul?.sources.some((entry) => entry.source === sourceFilter) ?? false)
      : seriesKey(row) === sourceFilter);

  let sources: AgentRunsResponse['sources'];
  if (isSoul) {
    sources = SOUL_WAKE_SOURCES.map((key) => ({
      key,
      label: null,
      count: rows.filter((row) => row.soul?.sources.some((entry) => entry.source === key)).length,
    }));
  } else {
    const bySeries = new Map<string, { key: string; label: string | null; count: number }>();
    for (const row of rows) {
      const key = seriesKey(row);
      const entry = bySeries.get(key) ?? { key, label: key === BACKGROUND_SOURCE ? null : row.source.title, count: 0 };
      entry.count += 1;
      bySeries.set(key, entry);
    }
    sources = [...bySeries.values()].sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : 1));
  }

  const filtered = rows.filter((row) => inSegment(row, segment) && matchesSource(row));
  const older = before ? filtered.filter((row) => compareRows(row, before) > 0) : filtered;
  const page = older.slice(0, limit);
  const remaining = older.length - page.length;

  return {
    agentGroupId,
    windowDays: RUNTIME_EVENTS_RETENTION_DAYS,
    counts,
    sources,
    rows: page,
    nextBefore: remaining > 0 && page.length > 0 ? encodeCursor(page[page.length - 1]!) : null,
    remaining,
    soulQuota: isSoul ? { sentToday, limit: SOUL_DAILY_LIMIT } : null,
    nextScheduled,
    readErrors,
  };
}
