import type http from 'node:http';

import type { ContainerServiceIdentity } from '../../shared/contracts/host-service.js';
import type { EventView, IssueGroupView, SessionView } from '../../shared/contracts/shared/runtime-board-wire.js';
import type { LedgerSessionUsageResult } from '../../shared/contracts/shared/session-detail-wire.js';
import type { GroupListItem } from '../../core/runtime-board/groups-list.js';
import type { UsageSeriesQuery, UsageSeriesRow, UsageSummary } from '../../core/runtime-board/usage-ledger.js';
import {
  assertSessionReadable,
  groupFilter,
  panelAccess,
  panelToolsOff,
  PanelForbiddenError,
  type PanelAccess,
  type PanelSettingsReader,
} from './access.js';
import type { PanelTurnPage } from './turn-summary.js';

export const PANEL_PATH_PREFIX = '/panel';

export const PANEL_LIMITS = {
  problems: { default: 20, max: 50 },
  problemOccurrences: 20,
  events: { default: 50, max: 100 },
  sessions: { default: 20, max: 50 },
  turns: { default: 5, max: 10 },
  sessionUsage: { default: 50, max: 100 },
  seriesDays: 92,
  seriesMonths: 24,
  groupStatusProblems: 5,
} as const;

const ISSUE_STATES = ['firing', 'resolved', 'expired', 'silenced', 'routine'] as const;
const HEALTH = ['running', 'idle', 'stuck', 'error', 'dormant'] as const;
const CONTAINER = ['running', 'idle', 'stopped'] as const;
const SEVERITIES = ['info', 'warn', 'error', 'critical'] as const;

export interface PanelReaders {
  listProblems(query: { agentGroupId?: string; states?: string[]; owner?: string; limit: number }): {
    problems: IssueGroupView[];
    complete: boolean;
    scannedEventCount: number;
  };
  getProblem(issueKey: string, agentGroupId?: string): IssueGroupView | null;
  eventChain(eventId: string): EventView[];
  listEvents(query: {
    agentGroupId?: string;
    sessionId?: string;
    taskId?: string;
    severities?: string[];
    before?: string;
    beforeId?: string;
    limit: number;
  }): { events: EventView[]; hasMore: boolean; nextBefore: string | null; nextBeforeId: string | null };
  listSessions(): SessionView[];
  sessionGroup(sessionId: string): string | null;
  sessionTurns(sessionId: string, page: { limit: number; cursor?: string }): PanelTurnPage;
  sessionUsage(sessionId: string, page: { limit: number; cursor?: string }): LedgerSessionUsageResult;
  usageSummary(agentGroupId?: string): UsageSummary;
  usageSeries(query: UsageSeriesQuery): UsageSeriesRow[];
  listGroups(includeArchived: boolean): GroupListItem[];
}

export class PanelQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PanelQueryError';
  }
}

class PanelNotFoundError extends Error {}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function text(params: URLSearchParams, key: string): string | undefined {
  const value = params.get(key)?.trim();
  return value ? value : undefined;
}

function limit(params: URLSearchParams, bounds: { default: number; max: number }): number {
  const raw = text(params, 'limit');
  if (raw === undefined) return bounds.default;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new PanelQueryError('limit must be a positive integer');
  return Math.min(value, bounds.max);
}

function offset(params: URLSearchParams): number {
  const raw = text(params, 'offset');
  if (raw === undefined) return 0;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new PanelQueryError('offset must be a non-negative integer');
  return value;
}

function oneOf<T extends string>(params: URLSearchParams, key: string, allowed: readonly T[]): T | undefined {
  const value = text(params, key);
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value))
    throw new PanelQueryError(`${key} must be one of ${allowed.join(', ')}`);
  return value as T;
}

function list<T extends string>(params: URLSearchParams, key: string, allowed: readonly T[]): T[] | undefined {
  const value = text(params, key);
  if (value === undefined) return undefined;
  const items = value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  for (const item of items)
    if (!(allowed as readonly string[]).includes(item))
      throw new PanelQueryError(`${key} must list values from ${allowed.join(', ')}`);
  return items.length ? (items as T[]) : undefined;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function seriesQuery(params: URLSearchParams, agentGroupId: string | undefined): UsageSeriesQuery {
  const granularity = oneOf(params, 'granularity', ['day', 'month'] as const) ?? 'day';
  const groupBy = oneOf(params, 'groupBy', ['agent_group', 'provider', 'model', 'kind'] as const) ?? 'agent_group';
  const from = text(params, 'from') ?? '';
  const to = text(params, 'to') ?? '';
  if (!DATE_RE.test(from) || !DATE_RE.test(to) || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to)))
    throw new PanelQueryError('from and to must be dates (YYYY-MM-DD)');
  if (from > to) throw new PanelQueryError('from must not be after to');
  const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
  if (granularity === 'day' && days > PANEL_LIMITS.seriesDays)
    throw new PanelQueryError(`a daily series covers at most ${PANEL_LIMITS.seriesDays} days`);
  const months =
    (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1;
  if (granularity === 'month' && months > PANEL_LIMITS.seriesMonths)
    throw new PanelQueryError(`a monthly series covers at most ${PANEL_LIMITS.seriesMonths} months`);
  return { granularity, groupBy, from, to, ...(agentGroupId === undefined ? {} : { agentGroupId }) };
}

function boundedProblem(problem: IssueGroupView): IssueGroupView & { occurrencesOmitted: number } {
  return {
    ...problem,
    occurrences: problem.occurrences.slice(0, PANEL_LIMITS.problemOccurrences),
    occurrencesOmitted: Math.max(0, problem.occurrences.length - PANEL_LIMITS.problemOccurrences),
  };
}

function scope(access: PanelAccess, agentGroupId: string | undefined) {
  return { caller: access.caller, agentGroupId: agentGroupId ?? null, allGroups: access.allGroups };
}

function groupStatus(readers: PanelReaders, group: GroupListItem, sessions: SessionView[]) {
  const own = sessions.filter((session) => session.agentGroupId === group.agentGroupId);
  const health = Object.fromEntries(HEALTH.map((state) => [state, 0])) as Record<(typeof HEALTH)[number], number>;
  for (const session of own) health[session.healthStatus] += 1;
  const firing = readers.listProblems({
    agentGroupId: group.agentGroupId,
    states: ['firing'],
    limit: PANEL_LIMITS.problems.max,
  });
  return {
    group,
    sessions: { listed: own.length, byHealth: health },
    firingProblems: {
      count: firing.problems.length,
      countIsLowerBound: !firing.complete || firing.problems.length >= PANEL_LIMITS.problems.max,
      latest: firing.problems.slice(0, PANEL_LIMITS.groupStatusProblems).map((problem) => ({
        issueKey: problem.issueKey,
        title: problem.title,
        lastSeenAt: problem.lastSeenAt,
        occurrenceCount: problem.occurrenceCount,
      })),
    },
  };
}

function route(access: PanelAccess, readers: PanelReaders, pathname: string, params: URLSearchParams): unknown {
  const path = pathname.slice(PANEL_PATH_PREFIX.length) || '/';

  if (path === '/problems') {
    const agentGroupId = groupFilter(access, text(params, 'agentGroupId'));
    const result = readers.listProblems({
      ...(agentGroupId === undefined ? {} : { agentGroupId }),
      states: list(params, 'states', ISSUE_STATES),
      owner: text(params, 'owner'),
      limit: limit(params, PANEL_LIMITS.problems),
    });
    return { scope: scope(access, agentGroupId), ...result };
  }
  const problem = /^\/problems\/([^/]+)$/.exec(path);
  if (problem) {
    const agentGroupId = access.allGroups ? undefined : access.caller;
    const found = readers.getProblem(decodeURIComponent(problem[1]), agentGroupId);
    if (!found) throw new PanelNotFoundError('problem not found');
    return { scope: scope(access, agentGroupId), problem: boundedProblem(found) };
  }

  if (path === '/events') {
    const agentGroupId = groupFilter(access, text(params, 'agentGroupId'));
    const sessionId = text(params, 'sessionId');
    if (sessionId !== undefined) assertSessionReadable(access, readers.sessionGroup(sessionId), 'metadata');
    const result = readers.listEvents({
      ...(agentGroupId === undefined ? {} : { agentGroupId }),
      sessionId,
      taskId: text(params, 'taskId'),
      severities: list(params, 'severities', SEVERITIES),
      before: text(params, 'before'),
      beforeId: text(params, 'beforeId'),
      limit: limit(params, PANEL_LIMITS.events),
    });
    return { scope: scope(access, agentGroupId), ...result };
  }
  const chain = /^\/events\/([^/]+)\/chain$/.exec(path);
  if (chain) {
    const eventId = decodeURIComponent(chain[1]);
    const events = readers.eventChain(eventId);
    const start = events.find((event) => event.id === eventId);
    if (access.allGroups) {
      if (!start) throw new PanelNotFoundError('event not found');
      return { scope: scope(access, undefined), events, omittedEvents: 0 };
    }
    if (start?.agentGroupId !== access.caller)
      throw new PanelForbiddenError('Event not found in the groups this agent group may read');
    const visible = events.filter((event) => event.agentGroupId === access.caller);
    return { scope: scope(access, access.caller), events: visible, omittedEvents: events.length - visible.length };
  }

  if (path === '/sessions') {
    const agentGroupId = groupFilter(access, text(params, 'agentGroupId'));
    const health = oneOf(params, 'health', HEALTH);
    const container = oneOf(params, 'containerStatus', CONTAINER);
    const channelType = text(params, 'channelType');
    const matching = readers
      .listSessions()
      .filter((session) => agentGroupId === undefined || session.agentGroupId === agentGroupId)
      .filter((session) => health === undefined || session.healthStatus === health)
      .filter((session) => container === undefined || session.containerStatus === container)
      .filter((session) => channelType === undefined || session.channelType === channelType)
      .sort((a, b) => (b.lastActive ?? '').localeCompare(a.lastActive ?? '') || a.id.localeCompare(b.id));
    const start = offset(params);
    const size = limit(params, PANEL_LIMITS.sessions);
    const sessions = matching.slice(start, start + size);
    return {
      scope: scope(access, agentGroupId),
      sessions,
      total: matching.length,
      offset: start,
      nextOffset: start + sessions.length < matching.length ? start + sessions.length : null,
    };
  }
  const session = /^\/sessions\/([^/]+)\/(turns|usage)$/.exec(path);
  if (session) {
    const sessionId = decodeURIComponent(session[1]);
    const owner = readers.sessionGroup(sessionId);
    assertSessionReadable(access, owner, session[2] === 'turns' ? 'turns' : 'metadata');
    if (owner === null) throw new PanelNotFoundError('session not found');
    const cursor = text(params, 'cursor');
    const page = { ...(cursor === undefined ? {} : { cursor }) };
    if (session[2] === 'turns')
      return { ...readers.sessionTurns(sessionId, { limit: limit(params, PANEL_LIMITS.turns), ...page }) };
    return {
      session: { id: sessionId, agentGroupId: owner },
      ...readers.sessionUsage(sessionId, { limit: limit(params, PANEL_LIMITS.sessionUsage), ...page }),
    };
  }

  if (path === '/usage/summary') {
    const agentGroupId = groupFilter(access, text(params, 'agentGroupId'));
    return { scope: scope(access, agentGroupId), summary: readers.usageSummary(agentGroupId) };
  }
  if (path === '/usage/series') {
    const agentGroupId = groupFilter(access, text(params, 'agentGroupId'));
    const query = seriesQuery(params, agentGroupId);
    return { scope: scope(access, agentGroupId), query, rows: readers.usageSeries(query) };
  }

  if (path === '/groups') {
    const agentGroupId = groupFilter(access, undefined);
    const groups = readers
      .listGroups(params.get('includeArchived') === '1')
      .filter((group) => agentGroupId === undefined || group.agentGroupId === agentGroupId);
    return { scope: scope(access, agentGroupId), groups };
  }
  if (path === '/groups/status') {
    const agentGroupId = groupFilter(access, text(params, 'agentGroupId')) ?? access.caller;
    const group = readers.listGroups(true).find((candidate) => candidate.agentGroupId === agentGroupId);
    if (!group) throw new PanelNotFoundError('agent group not found');
    return { scope: scope(access, agentGroupId), ...groupStatus(readers, group, readers.listSessions()) };
  }

  throw new PanelNotFoundError('not found');
}

export function createPanelHandler(deps: {
  resolveBearerIdentity: (bearer: string) => ContainerServiceIdentity | null;
  settings: PanelSettingsReader;
  readers: PanelReaders;
  isInvalidQuery?: (error: unknown) => boolean;
}): http.RequestListener {
  return (req, res) => {
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const identity = deps.resolveBearerIdentity(bearer);
    if (!identity) {
      json(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }
    if (panelToolsOff(deps.settings)) {
      json(res, 403, { ok: false, error: 'Panel tools are turned off on this installation', code: 'panel_tools_off' });
      return;
    }
    if (req.method !== 'GET') {
      json(res, 405, { ok: false, error: 'method not allowed' });
      return;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      const access = panelAccess(identity.agentGroupId, deps.settings);
      json(res, 200, { ok: true, ...(route(access, deps.readers, url.pathname, url.searchParams) as object) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof PanelForbiddenError) json(res, 403, { ok: false, error: message, code: 'forbidden' });
      else if (error instanceof PanelNotFoundError) json(res, 404, { ok: false, error: message, code: 'not_found' });
      else if (error instanceof PanelQueryError || deps.isInvalidQuery?.(error))
        json(res, 400, { ok: false, error: message, code: 'invalid_query' });
      else json(res, 500, { ok: false, error: message, code: 'read_failed' });
    }
  };
}
