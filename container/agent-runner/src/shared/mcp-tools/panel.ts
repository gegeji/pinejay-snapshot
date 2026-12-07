import { deriveHostUrl } from './host-fetch.js';
import { registerModuleTools } from './server.js';
import { z } from 'zod';

import { defineTool, err, ok, type McpToolDefinition, type ToolInput, type ToolSpec } from './types.js';

const DEFAULT_HOST_PANEL_URL = 'http://host.docker.internal:3001/panel';

function panelBaseUrl(): string {
  return deriveHostUrl('NANOCLAW_HOST_PANEL_URL', DEFAULT_HOST_PANEL_URL, (url) => {
    url.pathname = '/panel';
    url.search = '';
    url.hash = '';
  });
}

type PanelQuery = Record<string, string | number | boolean | readonly string[] | undefined>;

export async function panelGet(path: string, query: PanelQuery): Promise<unknown> {
  const bearer = process.env.NANOCLAW_HOST_SERVICE_BEARER;
  if (!bearer) throw new Error('Host panel bearer is unavailable');
  const url = new URL(`${panelBaseUrl().replace(/\/+$/, '')}${path}`);
  for (const [param, value] of Object.entries(query)) {
    if (value === undefined || value === '') continue;
    if (typeof value === 'object') {
      if (value.length) url.searchParams.set(param, value.join(','));
    } else if (typeof value === 'boolean') {
      if (value) url.searchParams.set(param, '1');
    } else url.searchParams.set(param, String(value));
  }
  const response = await fetch(url, { headers: { authorization: `Bearer ${bearer}` } });
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok || !body || body.ok !== true) {
    const reason = body && typeof body.error === 'string' ? body.error : `HTTP ${response.status}`;
    throw new Error(`Panel read refused or failed: ${reason}`);
  }
  const { ok: _ok, ...rest } = body;
  return rest;
}

function segment(value: string, name: string): string {
  if (!value.trim()) throw new Error(`${name} is required`);
  return encodeURIComponent(value.trim());
}

function forward<Input extends ToolInput>(
  spec: Omit<ToolSpec<Input>, 'handler'>,
  build: (input: z.output<Input>) => { path: string; query: PanelQuery },
): McpToolDefinition {
  return defineTool({
    ...spec,
    async handler(input) {
      try {
        const request = build(input);
        return ok(JSON.stringify(await panelGet(request.path, request.query), null, 2));
      } catch (error) {
        return err(error instanceof Error ? error.message : String(error));
      }
    },
  });
}

const GROUP = z
  .string()
  .optional()
  .describe(
    "Another agent group's id. Only groups granted all-group reads may name a group other than their own; omitted means your own group, or every group when you have that grant.",
  );

function pageSize(max: number, fallback: number) {
  return z.int().min(1).max(max).optional().describe(`Page size, default ${fallback}, at most ${max}`);
}

const CURSOR = z.string().optional().describe('nextCursor of the previous page');

export const panelListProblems = forward(
  {
    name: 'panel_list_problems',
    description:
      'Problems from the runtime panel (the Problems page): failures grouped by signature, with state, title, diagnosis, next step, owner, counts, first and last seen, and the latest three occurrences. Defaults to every state except expired. `complete: false` means the scan of retained events was cut short.',
    input: z.object({
      states: z
        .array(z.enum(['firing', 'resolved', 'expired', 'silenced', 'routine']))
        .optional()
        .describe('Only these states, e.g. ["firing"] for what is going wrong now'),
      owner: z.string().optional().describe('Only problems of this owning subsystem'),
      agent_group_id: GROUP,
      limit: pageSize(50, 20),
    }),
  },
  (input) => ({
    path: '/problems',
    query: { states: input.states, owner: input.owner, agentGroupId: input.agent_group_id, limit: input.limit },
  }),
);

export const panelGetProblem = forward(
  {
    name: 'panel_get_problem',
    description:
      'One problem by issueKey (from panel_list_problems), with stages, evidence and up to 20 occurrences (`occurrencesOmitted` counts the rest). Without all-group reads it is built from your own group’s events only.',
    input: z.object({ issue_key: z.string() }),
  },
  (input) => ({ path: `/problems/${segment(input.issue_key, 'issue_key')}`, query: {} }),
);

export const panelEventChain = forward(
  {
    name: 'panel_event_chain',
    description:
      'The causal chain of one run event, oldest first: the event and the events that caused it, at most 10 deep. Without all-group reads, links of the Host or other groups are left out and counted in `omittedEvents`.',
    input: z.object({ event_id: z.string() }),
  },
  (input) => ({ path: `/events/${segment(input.event_id, 'event_id')}/chain`, query: {} }),
);

export const panelListEvents = forward(
  {
    name: 'panel_list_events',
    description:
      'Run events, newest first: kind, severity, time, group, session, task, summary and detail. Page backwards with `before` = nextBefore and `before_id` = nextBeforeId while hasMore is true.',
    input: z.object({
      session_id: z.string().optional().describe('Only this session'),
      task_id: z.string().optional().describe('Only this task'),
      severities: z.array(z.enum(['info', 'warn', 'error', 'critical'])).optional(),
      agent_group_id: GROUP,
      before: z.string().optional().describe('nextBefore of the previous page'),
      before_id: z.string().optional().describe('nextBeforeId of the previous page'),
      limit: pageSize(100, 50),
    }),
  },
  (input) => ({
    path: '/events',
    query: {
      sessionId: input.session_id,
      taskId: input.task_id,
      severities: input.severities,
      agentGroupId: input.agent_group_id,
      before: input.before,
      beforeId: input.before_id,
      limit: input.limit,
    },
  }),
);

export const panelListSessions = forward(
  {
    name: 'panel_list_sessions',
    description:
      'Active sessions as the panel lists them, most recently active first: id, group, name, topic, channel, container status, health (running, idle, stuck, error, dormant), pending counts, last error and current tool. Page with `offset` = nextOffset.',
    input: z.object({
      agent_group_id: GROUP,
      health: z.enum(['running', 'idle', 'stuck', 'error', 'dormant']).optional(),
      container_status: z.enum(['running', 'idle', 'stopped']).optional(),
      channel_type: z.string().optional().describe('e.g. telegram, wechat, web'),
      offset: z.int().min(0).optional(),
      limit: pageSize(50, 20),
    }),
  },
  (input) => ({
    path: '/sessions',
    query: {
      agentGroupId: input.agent_group_id,
      health: input.health,
      containerStatus: input.container_status,
      channelType: input.channel_type,
      offset: input.offset,
      limit: input.limit,
    },
  }),
);

export const panelSessionTurns = forward(
  {
    name: 'panel_session_turns',
    description:
      'The latest turns of one session, oldest first within the page: the incoming message and replies (each cut to 500 characters; `truncatedChars` says how much was cut), tool calls by name and status, and token and cost totals. Page to older turns with `cursor` = nextCursor. Another group’s turns need a conversation-read grant.',
    input: z.object({ session_id: z.string(), cursor: CURSOR, limit: pageSize(10, 5) }),
  },
  (input) => ({
    path: `/sessions/${segment(input.session_id, 'session_id')}/turns`,
    query: { cursor: input.cursor, limit: input.limit },
  }),
);

export const panelSessionUsage = forward(
  {
    name: 'panel_session_usage',
    description:
      'Token and cost ledger rows of one session, newest page first, plus the total over the whole session. Page with `cursor` = nextCursor.',
    input: z.object({ session_id: z.string(), cursor: CURSOR, limit: pageSize(100, 50) }),
  },
  (input) => ({
    path: `/sessions/${segment(input.session_id, 'session_id')}/usage`,
    query: { cursor: input.cursor, limit: input.limit },
  }),
);

export const panelUsageSummary = forward(
  {
    name: 'panel_usage_summary',
    description:
      'Token and cost totals for today, the last 7 days, this month and all time (Asia/Shanghai calendar), as on the Usage page. Costs are USD; estimatedCostUsd is the price-table share and unpricedTurns counts turns without a cost.',
    input: z.object({ agent_group_id: GROUP }),
  },
  (input) => ({ path: '/usage/summary', query: { agentGroupId: input.agent_group_id } }),
);

export const panelUsageSeries = forward(
  {
    name: 'panel_usage_series',
    description:
      'Token and cost per day or month between two dates (inclusive, Asia/Shanghai), split by agent group, provider, model or kind. A daily series covers at most 92 days, a monthly one at most 24 months.',
    input: z.object({
      from: z.string().describe('YYYY-MM-DD'),
      to: z.string().describe('YYYY-MM-DD'),
      granularity: z.enum(['day', 'month']).optional(),
      group_by: z.enum(['agent_group', 'provider', 'model', 'kind']).optional(),
      agent_group_id: GROUP,
    }),
  },
  (input) => ({
    path: '/usage/series',
    query: {
      from: input.from,
      to: input.to,
      granularity: input.granularity,
      groupBy: input.group_by,
      agentGroupId: input.agent_group_id,
    },
  }),
);

export const panelListGroups = forward(
  {
    name: 'panel_list_groups',
    description:
      'Agent groups as the Groups page lists them: name, provider and model routes, bound channels, session counts and last activity. Without all-group reads only your own group.',
    input: z.object({ include_archived: z.boolean().optional() }),
  },
  (input) => ({ path: '/groups', query: { includeArchived: input.include_archived } }),
);

export const panelGroupStatus = forward(
  {
    name: 'panel_group_status',
    description:
      'One agent group’s status: its group entry, its listed sessions counted by health, and its firing problems (count and the latest five). Defaults to your own group.',
    input: z.object({ agent_group_id: GROUP }),
  },
  (input) => ({ path: '/groups/status', query: { agentGroupId: input.agent_group_id } }),
);

registerModuleTools('panel', 'panel-tools', [
  panelListProblems,
  panelGetProblem,
  panelEventChain,
  panelListEvents,
  panelListSessions,
  panelSessionTurns,
  panelSessionUsage,
  panelUsageSummary,
  panelUsageSeries,
  panelListGroups,
  panelGroupStatus,
]);
