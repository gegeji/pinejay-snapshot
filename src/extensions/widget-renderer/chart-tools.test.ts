import BetterSqlite3 from 'better-sqlite3';
import { Buffer } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { getWidget } from './db.js';
import { handleWidgetRequest, type WidgetRouteContext } from './routes.js';

vi.mock('../../../container/agent-runner/src/shared/mcp-tools/server.js', () => ({
  registerModuleTools: () => undefined,
}));
vi.mock('../../../container/agent-runner/src/core/db/messages-out.js', () => ({
  writeMessageOutIdempotent: () => undefined,
}));
vi.mock('../../../container/agent-runner/src/core/db/session-routing.js', () => ({
  getSessionRouting: () => null,
}));

import {
  CHART_COLOR_TOKENS,
  handleBarChart,
  handlePieChart,
} from '../../../container/agent-runner/src/shared/mcp-tools/charts.js';
import { migratedCentralDbImage } from '../../shared/db/__tests__/migrated-test-db.js';

const originalFetch = globalThis.fetch;
let ctx: WidgetRouteContext;
let responses: Array<{ status: number; body: unknown }>;

beforeEach(() => {
  const db = new BetterSqlite3(migratedCentralDbImage());
  ctx = {
    db,
    dashboardSecret: 'secret123',
    publicUrlBase: 'http://localhost:3200',
    logSendPrompt: () => {},
    rasterize: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    routeWidgetPrompt: async () => true,
    getWidgetPromptStatus: async () => ({ status: 'idle', requestedAt: null }),
    onWidgetsChanged: () => {},
  };
  responses = [];
  process.env.NANOCLAW_HOST_WIDGET_URL = 'http://host:3200';
  process.env.NANOCLAW_AGENT_GROUP_ID = 'chart_group';
  process.env.NANOCLAW_SESSION_ID = 'sess_chart';
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(url));
    const result = await handleWidgetRequest(ctx, {
      method: init?.method ?? 'GET',
      url: pathname.replace(/^\/widgets/, ''),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    responses.push({ status: result.status, body: result.body });
    return new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.NANOCLAW_HOST_WIDGET_URL;
  delete process.env.NANOCLAW_AGENT_GROUP_ID;
  delete process.env.NANOCLAW_SESSION_ID;
});

const DATA = [
  { label: 'telegram', value: 50 },
  { label: 'discord', value: 30 },
  { label: 'imessage', value: 20 },
];

describe.each([
  ['pieChart', handlePieChart],
  ['barChart', handleBarChart],
])('%s drafts pass the Host theme check', (_name, handle) => {
  test.each([
    ['the default palette', DATA],
    ['theme token colors', DATA.map((d, i) => ({ ...d, color: `var(--chart-${i + 3})` }))],
  ])('with %s', async (_label, data) => {
    const result = await handle({ title: 'Channel share', description: 'Messages by channel.', data });
    expect(responses).toEqual([{ status: 201, body: expect.objectContaining({ id: expect.any(String) }) }]);
    expect(result.isError).toBeFalsy();
    const { id } = responses[0]!.body as { id: string };
    expect(getWidget(ctx.db, id)?.artifactKind).toBe('chart');
  });
});

describe.each([
  ['pieChart', handlePieChart],
  ['barChart', handleBarChart],
])('%s accepts only colors the Host theme check accepts', (_name, handle) => {
  test.each(CHART_COLOR_TOKENS.map((token) => [token]))('var(--%s)', async (token) => {
    const result = await handle({
      title: 'Channel share',
      description: 'Messages by channel.',
      data: DATA.map((d) => ({ ...d, color: `var(--${token})` })),
    });
    expect(result.isError).toBeFalsy();
    expect(responses).toEqual([{ status: 201, body: expect.objectContaining({ id: expect.any(String) }) }]);
  });
});
