import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb } from '../../shared/db/index.js';
import { createAgentGroup } from '../../shared/db/agent-groups.js';
import { createMessagingGroup } from '../../shared/db/messaging-groups.js';
import { createSession } from '../../shared/db/sessions.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';
import type { ContainerServiceIdentity } from '../../shared/contracts/host-service.js';
import { upsertNmemScopeSetting } from './nmem-policy.js';
import { createNmemOutletHandler } from './nmem-outlet.js';

const REAL_KEY = 'nmem-real-key-7f3c1e-unique';
const CONTAINER_BEARER = 'bg-bearer-container-only';

interface UpstreamCall {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let upstream: http.Server;
let outlet: http.Server;
let upstreamCalls: UpstreamCall[];
let outletBase: string;
let settingsValues: Record<string, string>;

function now(): string {
  return new Date().toISOString();
}

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function setCapability(capabilityMode: 'observe' | 'contribute' | 'curate' | 'admin'): void {
  upsertNmemScopeSetting({ scopeType: 'messaging_group', scopeId: 'mg-1', capabilityMode });
}

async function call(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string>; bearer?: string | null } = {},
): Promise<Response> {
  const bearer = init.bearer === undefined ? CONTAINER_BEARER : init.bearer;
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (bearer) {
    headers.Authorization = `Bearer ${bearer}`;
    headers['X-NMEM-API-Key'] = bearer;
  }
  let body: string | undefined;
  if (init.body !== undefined) {
    body = typeof init.body === 'string' ? init.body : JSON.stringify(init.body);
    headers['content-type'] = 'application/json';
  }
  const res = await fetch(`${outletBase}/nmem${path}`, { method: init.method ?? 'GET', headers, body });
  await res.clone().arrayBuffer();
  return res;
}

function toolCall(name: string, id = 1) {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } };
}

beforeEach(async () => {
  initMigratedTestDb();
  createAgentGroup({ id: 'qa_agent', name: 'QA', folder: 'qa', created_at: now() });
  createMessagingGroup({
    id: 'mg-1',
    channel_type: 'telegram',
    platform_id: 'tg-1',
    name: 'QA Chat',
    is_group: 1,
    unknown_sender_policy: 'strict',
    created_at: now(),
  });
  createSession({
    id: 'sess-1',
    agent_group_id: 'qa_agent',
    messaging_group_id: 'mg-1',
    thread_id: null,
    logical_channel_id: null,
    status: 'active',
    container_status: 'running',
    last_active: null,
    created_at: now(),
  });

  upstreamCalls = [];
  upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      upstreamCalls.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      if (req.url?.startsWith('/base/mcp')) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'mcp-1' });
        res.write('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n');
        setTimeout(() => res.end('event: message\ndata: {"done":true}\n\n'), 20);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  const upstreamBase = await listen(upstream);
  settingsValues = { NMEM_API_URL: `${upstreamBase}/base`, NMEM_API_KEY: REAL_KEY };

  const identities: Record<string, ContainerServiceIdentity> = {
    [CONTAINER_BEARER]: { agentGroupId: 'qa_agent', sessionId: 'sess-1' },
  };
  outlet = http.createServer(
    createNmemOutletHandler({
      settings: { get: (key) => settingsValues[key], processEnv: () => ({}) },
      resolveBearerIdentity: (bearer) => identities[bearer] ?? null,
    }),
  );
  outletBase = await listen(outlet);
});

afterEach(async () => {
  await new Promise<void>((resolve) => outlet.close(() => resolve()));
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  closeDb();
});

describe('nMem outlet credentials', () => {
  it('refuses a missing or unknown credential without reaching the memory server', async () => {
    expect((await call('/agent/evolves', { bearer: null })).status).toBe(401);
    expect((await call('/agent/evolves', { bearer: 'not-a-container' })).status).toBe(401);
    expect((await call('/agent/evolves', { bearer: REAL_KEY })).status).toBe(401);
    expect(upstreamCalls).toEqual([]);
  });

  it('refuses a request whose two credential headers disagree', async () => {
    const res = await fetch(`${outletBase}/nmem/agent/evolves`, {
      headers: { Authorization: `Bearer ${CONTAINER_BEARER}`, 'X-NMEM-API-Key': 'other' },
    });
    expect(res.status).toBe(401);
    expect(upstreamCalls).toEqual([]);
  });

  it('swaps the container credential for the real key on the way upstream', async () => {
    const res = await call('/agent/feed/events?limit=5');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(upstreamCalls).toHaveLength(1);
    const [forwarded] = upstreamCalls;
    expect(forwarded.method).toBe('GET');
    expect(forwarded.url).toBe('/base/agent/feed/events?limit=5');
    expect(forwarded.headers.authorization).toBe(`Bearer ${REAL_KEY}`);
    expect(forwarded.headers['x-nmem-api-key']).toBe(REAL_KEY);
    expect(JSON.stringify(forwarded.headers)).not.toContain(CONTAINER_BEARER);
  });

  it('refuses everything when the session behind the credential is gone', async () => {
    closeDb();
    initMigratedTestDb();
    expect((await call('/agent/evolves')).status).toBe(403);
    expect(upstreamCalls).toEqual([]);
  });

  it('refuses everything when the memory tools are switched off', async () => {
    settingsValues.NMEM_MCP_ENABLED = '0';
    expect((await call('/agent/evolves')).status).toBe(403);
    expect((await call('/mcp/', { method: 'POST', body: toolCall('memory_search') })).status).toBe(403);
    expect(upstreamCalls).toEqual([]);
  });
});

describe('nMem outlet in the observe tier', () => {
  beforeEach(() => setCapability('observe'));

  it('passes the built-in read endpoints and read-only MCP traffic', async () => {
    expect((await call('/agent/feed/events')).status).toBe(200);
    expect((await call('/agent/evolves?limit=10')).status).toBe(200);
    for (const body of [
      { jsonrpc: '2.0', id: 0, method: 'initialize', params: {} },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      toolCall('memory_search'),
      [toolCall('mem_fs', 2), toolCall('thread_search', 3)],
    ]) {
      expect((await call('/mcp/', { method: 'POST', body })).status).toBe(200);
    }
    expect(upstreamCalls.map((entry) => `${entry.method} ${entry.url}`)).toEqual([
      'GET /base/agent/feed/events',
      'GET /base/agent/evolves?limit=10',
      ...Array(5).fill('POST /base/mcp/'),
    ]);
  });

  it.each(['memory_delete', 'memory_update', 'memory_add', 'memory_merge'])('refuses tools/call %s', async (name) => {
    expect((await call('/mcp/', { method: 'POST', body: toolCall(name) })).status).toBe(403);
    expect(upstreamCalls).toEqual([]);
  });

  it('refuses a batch that hides one write among reads', async () => {
    const body = [toolCall('memory_search', 1), toolCall('memory_delete', 2)];
    expect((await call('/mcp/', { method: 'POST', body })).status).toBe(403);
    expect(upstreamCalls).toEqual([]);
  });

  it('refuses REST writes, deletes and endpoints outside the list', async () => {
    const attempts: Array<[string, string]> = [
      ['DELETE', '/memories/m-1'],
      ['POST', '/memories'],
      ['PATCH', '/memories/m-1'],
      ['GET', '/memories'],
      ['POST', '/memories/merge'],
      ['GET', '/agent/evolves/../../memories'],
      ['GET', '/health'],
      ['POST', '/agent/evolves'],
    ];
    for (const [method, path] of attempts) {
      expect({ method, path, status: (await call(path, { method })).status }).toEqual({ method, path, status: 403 });
    }
    expect(upstreamCalls).toEqual([]);
  });
});

describe('nMem outlet in the contribute tier', () => {
  beforeEach(() => setCapability('contribute'));

  it('passes memory_add and memory_update through MCP', async () => {
    expect((await call('/mcp/', { method: 'POST', body: toolCall('memory_add') })).status).toBe(200);
    expect((await call('/mcp/', { method: 'POST', body: toolCall('memory_update') })).status).toBe(200);
    expect(upstreamCalls.map((entry) => `${entry.method} ${entry.url}`)).toEqual([
      'POST /base/mcp/',
      'POST /base/mcp/',
    ]);
    expect(JSON.parse(upstreamCalls[0].body)).toEqual(toolCall('memory_add'));
  });

  it('still refuses delete, and REST writes that no container code calls', async () => {
    expect((await call('/mcp/', { method: 'POST', body: toolCall('memory_delete') })).status).toBe(403);
    expect((await call('/memories/m-1', { method: 'DELETE' })).status).toBe(403);
    expect((await call('/memories', { method: 'POST', body: { content: 'x' } })).status).toBe(403);
    expect((await call('/memories/m-1', { method: 'PATCH', body: { content: 'y' } })).status).toBe(403);
    expect(upstreamCalls).toEqual([]);
  });
});

describe('nMem outlet in the admin tier', () => {
  beforeEach(() => setCapability('admin'));

  it('refuses delete and merge like every other tier', async () => {
    expect((await call('/mcp/', { method: 'POST', body: toolCall('memory_delete') })).status).toBe(403);
    expect((await call('/mcp/', { method: 'POST', body: toolCall('memory_merge') })).status).toBe(403);
    expect((await call('/memories/m-1', { method: 'DELETE' })).status).toBe(403);
    expect(upstreamCalls).toEqual([]);
  });
});

describe('nMem outlet MCP framing', () => {
  it.each([
    ['not JSON', '{"jsonrpc":'],
    ['an empty batch', []],
    ['a message without a method', { jsonrpc: '2.0', id: 1, result: {} }],
    ['a tools/call without a name', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} }],
    ['a method outside the list', { jsonrpc: '2.0', id: 1, method: 'resources/read', params: {} }],
  ])('refuses %s', async (_label, body) => {
    expect((await call('/mcp/', { method: 'POST', body })).status).toBe(403);
    expect(upstreamCalls).toEqual([]);
  });

  it('refuses the MCP GET and DELETE forms without reaching the memory server', async () => {
    expect((await call('/mcp/', { method: 'GET' })).status).toBe(405);
    expect((await call('/mcp/', { method: 'DELETE' })).status).toBe(405);
    expect(upstreamCalls).toEqual([]);
  });

  it('streams the event-stream response through unchanged, MCP headers included both ways', async () => {
    const res = await call('/mcp/', {
      method: 'POST',
      body: toolCall('memory_search'),
      headers: {
        accept: 'application/json, text/event-stream',
        'mcp-session-id': 'mcp-1',
        'mcp-protocol-version': '2025-06-18',
      },
    });
    expect(upstreamCalls[0].headers).toMatchObject({
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-session-id': 'mcp-1',
      'mcp-protocol-version': '2025-06-18',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(res.headers.get('mcp-session-id')).toBe('mcp-1');
    expect(await res.text()).toBe(
      'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\nevent: message\ndata: {"done":true}\n\n',
    );
    expect(JSON.parse(upstreamCalls[0].body)).toEqual(toolCall('memory_search'));
    expect(upstreamCalls[0].headers['x-nmem-api-key']).toBe(REAL_KEY);
  });
});
