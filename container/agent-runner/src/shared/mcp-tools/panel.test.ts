import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import {
  panelEventChain,
  panelGetProblem,
  panelGroupStatus,
  panelListEvents,
  panelListGroups,
  panelListProblems,
  panelListSessions,
  panelSessionTurns,
  panelSessionUsage,
  panelUsageSeries,
  panelUsageSummary,
} from './panel.js';
import { resultText } from './test-helpers.js';

const TOOLS = [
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
];

const originalFetch = globalThis.fetch;
const saved = {
  bearer: process.env.NANOCLAW_HOST_SERVICE_BEARER,
  url: process.env.NANOCLAW_HOST_PANEL_URL,
};
let requests: Array<{ url: URL; authorization: string | null; method: string }> = [];

function respond(status: number, body: unknown): void {
  globalThis.fetch = mock(async (input: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    requests.push({
      url: new URL(String(input)),
      authorization: headers.get('authorization'),
      method: init?.method ?? 'GET',
    });
    return Response.json(body, { status });
  }) as unknown as typeof fetch;
}

function restore(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(() => {
  requests = [];
  process.env.NANOCLAW_HOST_SERVICE_BEARER = 'panel-bearer';
  process.env.NANOCLAW_HOST_PANEL_URL = 'http://gateway.test:3001/panel';
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  restore('NANOCLAW_HOST_SERVICE_BEARER', saved.bearer);
  restore('NANOCLAW_HOST_PANEL_URL', saved.url);
});

describe('panel tool schemas', () => {
  test('are read tools named panel_ with object schemas and the ids they need required', () => {
    expect(TOOLS.map((tool) => tool.tool.name)).toEqual([
      'panel_list_problems',
      'panel_get_problem',
      'panel_event_chain',
      'panel_list_events',
      'panel_list_sessions',
      'panel_session_turns',
      'panel_session_usage',
      'panel_usage_summary',
      'panel_usage_series',
      'panel_list_groups',
      'panel_group_status',
    ]);
    for (const tool of TOOLS) expect(tool.tool.inputSchema.type).toBe('object');
    const required = Object.fromEntries(TOOLS.map((tool) => [tool.tool.name, tool.tool.inputSchema.required ?? []]));
    expect(required.panel_get_problem).toEqual(['issue_key']);
    expect(required.panel_event_chain).toEqual(['event_id']);
    expect(required.panel_session_turns).toEqual(['session_id']);
    expect(required.panel_session_usage).toEqual(['session_id']);
    expect(required.panel_usage_series).toEqual(['from', 'to']);
  });

  test('state their page-size bounds in the schema', () => {
    const maxima = (tool: (typeof TOOLS)[number]) =>
      (tool.tool.inputSchema.properties as Record<string, { maximum?: number }>).limit?.maximum;
    expect(maxima(panelListProblems)).toBe(50);
    expect(maxima(panelListEvents)).toBe(100);
    expect(maxima(panelListSessions)).toBe(50);
    expect(maxima(panelSessionTurns)).toBe(10);
    expect(maxima(panelSessionUsage)).toBe(100);
  });
});

describe('panel tool requests', () => {
  test('forward arguments as Host query parameters with the container bearer', async () => {
    respond(200, { ok: true, scope: { caller: 'g1' }, problems: [] });
    const result = await panelListProblems.handler({ states: ['firing', 'resolved'], agent_group_id: 'g2', limit: 5 });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(resultText(result))).toEqual({ scope: { caller: 'g1' }, problems: [] });
    const [request] = requests;
    expect(request.method).toBe('GET');
    expect(request.authorization).toBe('Bearer panel-bearer');
    expect(request.url.pathname).toBe('/panel/problems');
    expect(Object.fromEntries(request.url.searchParams)).toEqual({
      states: 'firing,resolved',
      agentGroupId: 'g2',
      limit: '5',
    });
  });

  test('put ids in the path, encoded', async () => {
    respond(200, { ok: true });
    await panelSessionTurns.handler({ session_id: 'sess/1', cursor: 'abc', limit: 3 });
    await panelEventChain.handler({ event_id: 'evt 1' });
    await panelListGroups.handler({ include_archived: true });
    expect(requests.map((request) => request.url.pathname + request.url.search)).toEqual([
      '/panel/sessions/sess%2F1/turns?cursor=abc&limit=3',
      '/panel/events/evt%201/chain',
      '/panel/groups?includeArchived=1',
    ]);
  });

  test('surface a Host refusal as a tool error with its reason', async () => {
    respond(403, { ok: false, error: 'This agent group may read only its own group', code: 'forbidden' });
    const result = await panelUsageSummary.handler({ agent_group_id: 'other' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('may read only its own group');
  });

  test('refuse a missing id before calling the Host', async () => {
    respond(200, { ok: true });
    const result = await panelGetProblem.handler({});
    expect(result.isError).toBe(true);
    expect(requests).toHaveLength(0);
  });

  test('fail without the container bearer', async () => {
    delete process.env.NANOCLAW_HOST_SERVICE_BEARER;
    respond(200, { ok: true });
    const result = await panelGroupStatus.handler({});
    expect(result.isError).toBe(true);
    expect(requests).toHaveLength(0);
  });
});
