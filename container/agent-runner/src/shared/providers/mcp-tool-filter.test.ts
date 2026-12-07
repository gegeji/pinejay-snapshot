import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport as ClaudeSideTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport, ProtocolError, ProtocolErrorCode, Server } from '@modelcontextprotocol/server';

import { _setRuntimeEventsDirResolverForTests } from '../../core/structured-events.js';
import { claudeMcpServers } from './claude.js';
import {
  createToolFilterServer,
  effectiveMcpServers,
  recordRuntimeRefusalFromCodexStderr,
  recordRuntimeRefusalsFromClaudeMessage,
} from './mcp-tool-filter.js';
import type { McpServerConfig } from './types.js';

const SERVER_TOOLS = ['memory_search', 'memory_add', 'memory_delete', 'thread_delete'];
const UPSTREAM: McpServerConfig = { type: 'streamableHttp', url: 'http://memory.test/mcp/' };

async function connectFilter(allowed: string[], serverTools: readonly string[] = SERVER_TOOLS) {
  const reached: string[] = [];
  const upstream = new Server({ name: 'upstream', version: '1' }, { capabilities: { tools: {} } });
  upstream.setRequestHandler('tools/list', async () => ({
    tools: serverTools.map((name) => ({ name, inputSchema: { type: 'object' as const } })),
  }));
  upstream.setRequestHandler('tools/call', async (request) => {
    reached.push(request.params.name);
    return { content: [{ type: 'text', text: `ran ${request.params.name}` }] };
  });
  const filter = createToolFilterServer('nowledge-mem', UPSTREAM, allowed, () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    void upstream.connect(serverSide);
    return clientSide;
  });
  const [agentSide, filterSide] = ClaudeSideTransport.createLinkedPair();
  await filter.connect(filterSide);
  const agent = new Client({ name: 'agent', version: '1' });
  await agent.connect(agentSide);
  return { agent, reached };
}

afterEach(() => _setRuntimeEventsDirResolverForTests(null));

describe('createToolFilterServer', () => {
  test('lists only the tools in the list', async () => {
    const { agent } = await connectFilter(['memory_search', 'memory_add']);
    const { tools } = await agent.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['memory_search', 'memory_add']);
  });

  test('forwards a listed call and refuses an unlisted one before it reaches the server, with a runtime event', async () => {
    const events = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-filter-events-'));
    _setRuntimeEventsDirResolverForTests(() => events);
    const { agent, reached } = await connectFilter(['memory_search']);

    const allowed = await agent.callTool({ name: 'memory_search', arguments: {} });
    expect(allowed.isError).toBeFalsy();
    const refused = await agent.callTool({ name: 'memory_delete', arguments: { id: 'm1' } });
    expect(refused.isError).toBe(true);

    expect(reached).toEqual(['memory_search']);
    const recorded = fs.readdirSync(events).map((file) => fs.readFileSync(path.join(events, file), 'utf8'));
    expect(recorded.some((text) => text.includes('MCP_TOOL_NOT_ALLOWED') && text.includes('memory_delete'))).toBe(true);
  });
});

describe('the memory list the Host pins', () => {
  const DESTRUCTIVE = [
    'memory_delete',
    'thread_delete',
    'entity_delete',
    'label_delete',
    'memory_relation_delete',
    'entity_merge',
    'label_merge',
    'memory_supersede',
  ];
  const PINNED = ['memory_search', 'mem_fs', 'thread_search', 'read_context_bundle', 'memory_add', 'memory_update'];

  test('leaves every delete, merge and overwrite tool invisible and unreachable', async () => {
    const events = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-filter-events-'));
    _setRuntimeEventsDirResolverForTests(() => events);
    const { agent, reached } = await connectFilter(PINNED, [...PINNED, ...DESTRUCTIVE, 'sync_thread']);

    const { tools } = await agent.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([...PINNED].sort());
    for (const name of DESTRUCTIVE) {
      const refused = await agent.callTool({ name, arguments: {} });
      expect(refused.isError).toBe(true);
    }
    expect(reached).toEqual([]);
  });
});

describe('effectiveMcpServers', () => {
  const servers = { 'nowledge-mem': UPSTREAM, other: UPSTREAM };

  test('keeps listed servers with their lists and unlisted servers whole', () => {
    const result = effectiveMcpServers(servers, { 'nowledge-mem': ['memory_search'] });
    expect(Object.keys(result.mcpServers)).toEqual(['nowledge-mem', 'other']);
    expect(result.mcpServerToolAllow).toEqual({ 'nowledge-mem': ['memory_search'] });
  });

  test('does not mount a server whose list is empty', () => {
    const result = effectiveMcpServers(servers, { other: [], 'nowledge-mem': ['memory_search'] });
    expect(Object.keys(result.mcpServers)).toEqual(['nowledge-mem']);
    expect(result.mcpServerToolAllow).toEqual({ 'nowledge-mem': ['memory_search'] });
  });

  test('does not mount the memory server without a list', () => {
    const result = effectiveMcpServers(servers, undefined);
    expect(Object.keys(result.mcpServers)).toEqual(['other']);
    expect(result.mcpServerToolAllow).toBeUndefined();
  });
});

describe('claudeMcpServers', () => {
  test('mounts a listed server behind the filter under its own name and leaves out an empty list', () => {
    const mounted = claudeMcpServers(
      { 'nowledge-mem': UPSTREAM, other: UPSTREAM, empty: UPSTREAM },
      { 'nowledge-mem': ['memory_search'], empty: [] },
    );
    expect(mounted['nowledge-mem']).toMatchObject({ type: 'sdk', name: 'nowledge-mem' });
    expect(mounted.other).toEqual({ type: 'http', url: 'http://memory.test/mcp/' });
    expect(mounted.empty).toBeUndefined();
  });
});

function reconnectingUpstream(options: { failConnects?: () => boolean } = {}) {
  const live: Array<{ server: Server; transport: InMemoryTransport }> = [];
  let connects = 0;
  let failNextCall = false;
  const connect = () => {
    connects += 1;
    if (options.failConnects?.()) throw new Error('connect ECONNREFUSED');
    const server = new Server({ name: 'upstream', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({
      tools: SERVER_TOOLS.map((name) => ({ name, inputSchema: { type: 'object' as const } })),
    }));
    const connection = connects;
    server.setRequestHandler('tools/call', async (request) => {
      if (request.params.arguments?.bad) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'bad arguments');
      return { content: [{ type: 'text', text: `ran ${request.params.name} on connection ${connection}` }] };
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    void server.connect(serverSide);
    live.push({ server, transport: serverSide });
    const send = clientSide.send.bind(clientSide);
    clientSide.send = async (message, sendOptions) => {
      if (failNextCall && 'method' in message && message.method === 'tools/call') {
        failNextCall = false;
        throw new Error('Streamable HTTP error: Error POSTing to endpoint: session not found');
      }
      return send(message, sendOptions);
    };
    return clientSide;
  };
  return {
    connect,
    connects: () => connects,
    dropServer: async () => {
      await live.at(-1)!.server.close();
    },
    failNextCall: () => {
      failNextCall = true;
    },
  };
}

async function agentFor(filter: McpServer) {
  const [agentSide, filterSide] = ClaudeSideTransport.createLinkedPair();
  await filter.connect(filterSide);
  const agent = new Client({ name: 'agent', version: '1' });
  await agent.connect(agentSide);
  return agent;
}

const text = (result: Awaited<ReturnType<Client['callTool']>>) =>
  (result.content as Array<{ text?: string }>)[0]?.text ?? '';

describe('createToolFilterServer reconnects to the upstream', () => {
  test('after the upstream closes the connection, the next call opens a new one', async () => {
    const upstream = reconnectingUpstream();
    const agent = await agentFor(createToolFilterServer('nowledge-mem', UPSTREAM, ['memory_search'], upstream.connect));

    expect(text(await agent.callTool({ name: 'memory_search', arguments: {} }))).toContain('connection 1');
    await upstream.dropServer();
    const after = await agent.callTool({ name: 'memory_search', arguments: {} });
    expect(after.isError).toBeFalsy();
    expect(text(after)).toContain('connection 2');
    expect(upstream.connects()).toBe(2);
  });

  test('a call the transport could not deliver fails, and the next call reconnects', async () => {
    const upstream = reconnectingUpstream();
    const agent = await agentFor(createToolFilterServer('nowledge-mem', UPSTREAM, ['memory_search'], upstream.connect));

    await agent.callTool({ name: 'memory_search', arguments: {} });
    upstream.failNextCall();
    await expect(agent.callTool({ name: 'memory_search', arguments: {} })).rejects.toThrow(/session not found/);
    expect(text(await agent.callTool({ name: 'memory_search', arguments: {} }))).toContain('connection 2');
  });

  test('a tool error from the upstream keeps the connection', async () => {
    const upstream = reconnectingUpstream();
    const agent = await agentFor(createToolFilterServer('nowledge-mem', UPSTREAM, ['memory_search'], upstream.connect));

    await agent.callTool({ name: 'memory_search', arguments: {} });
    const failed = await agent.callTool({ name: 'memory_search', arguments: { bad: true } }).catch((err) => err);
    expect(failed).toMatchObject({ code: -32602, message: expect.stringMatching(/bad arguments/) });
    expect(text(await agent.callTool({ name: 'memory_search', arguments: {} }))).toContain('connection 1');
    expect(upstream.connects()).toBe(1);
  });

  test('failed connects back off, doubling to a ceiling, and a success resets the wait', async () => {
    let down = true;
    let clock = 1_000_000;
    const upstream = reconnectingUpstream({ failConnects: () => down });
    const agent = await agentFor(
      createToolFilterServer('nowledge-mem', UPSTREAM, ['memory_search'], upstream.connect, { now: () => clock }),
    );
    const call = () => agent.callTool({ name: 'memory_search', arguments: {} });

    await expect(call()).rejects.toThrow(/ECONNREFUSED/);
    expect(upstream.connects()).toBe(1);
    await expect(call()).rejects.toThrow(/next connection attempt/);
    expect(upstream.connects()).toBe(1);
    clock += 1_000;
    await expect(call()).rejects.toThrow(/ECONNREFUSED/);
    expect(upstream.connects()).toBe(2);
    clock += 1_000;
    await expect(call()).rejects.toThrow(/next connection attempt/);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      clock += 60_000;
      await expect(call()).rejects.toThrow(/ECONNREFUSED/);
    }
    expect(upstream.connects()).toBe(12);
    clock += 59_999;
    await expect(call()).rejects.toThrow(/next connection attempt/);
    clock += 1;
    down = false;
    expect(text(await call())).toContain('ran memory_search');
    upstream.failNextCall();
    await expect(call()).rejects.toThrow(/session not found/);
    expect(text(await call())).toContain('ran memory_search');
  });
});

describe('refusals by the runtime itself', () => {
  const ALLOW = { 'nowledge-mem': ['memory_search'] };
  const recorded = (dir: string) => fs.readdirSync(dir).map((file) => fs.readFileSync(path.join(dir, file), 'utf8'));

  test('Claude: an unknown tool of a listed server becomes a runtime event', () => {
    const events = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-filter-events-'));
    _setRuntimeEventsDirResolverForTests(() => events);
    const result = (name: string, isError = true) => ({
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            is_error: isError,
            content: `<tool_use_error>Error: No such tool available: ${name}</tool_use_error>`,
          },
        ],
      },
    });
    recordRuntimeRefusalsFromClaudeMessage(result('mcp__nowledge-mem__memory_delete'), ALLOW);
    recordRuntimeRefusalsFromClaudeMessage(result('mcp__other__memory_delete'), ALLOW);
    recordRuntimeRefusalsFromClaudeMessage(result('mcp__nowledge-mem__thread_delete', false), ALLOW);
    recordRuntimeRefusalsFromClaudeMessage({ type: 'assistant', message: { content: [] } }, ALLOW);

    const texts = recorded(events);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('MCP_TOOL_NOT_ALLOWED');
    expect(texts[0]).toContain('mcp__nowledge-mem__memory_delete');
  });

  test('Codex: an unsupported call to a listed server becomes a runtime event', () => {
    const events = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-filter-events-'));
    _setRuntimeEventsDirResolverForTests(() => events);
    recordRuntimeRefusalFromCodexStderr(
      '\u001b[2m2026-11-18T14:59:13.385437Z\u001b[0m \u001b[31mERROR\u001b[0m \u001b[2mcodex_core::tools::router\u001b[0m\u001b[2m:\u001b[0m \u001b[3merror\u001b[0m\u001b[2m=\u001b[0munsupported call: mcp__nowledge_memmemory_delete',
      ALLOW,
    );
    recordRuntimeRefusalFromCodexStderr(
      'ERROR codex_core::tools::router: error=unsupported call: shell_command',
      ALLOW,
    );
    recordRuntimeRefusalFromCodexStderr('INFO something else mcp__nowledge_memmemory_delete', ALLOW);

    const texts = recorded(events);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('mcp__nowledge-mem__memory_delete');
  });
});

describe('createToolFilterServer over HTTP', () => {
  test('works against a memory endpoint that answers GET and DELETE with 405', async () => {
    const seen: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.method !== 'POST') {
          seen.push(request.method);
          return new Response(null, { status: 405 });
        }
        const message = await request.json();
        seen.push(message.method);
        if (message.id === undefined) return new Response(null, { status: 202 });
        const reply = (result: unknown) =>
          Response.json({ jsonrpc: '2.0', id: message.id, result }, { headers: { 'mcp-session-id': 's-405' } });
        if (message.method === 'initialize') {
          return reply({
            protocolVersion: message.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'memory', version: '1' },
          });
        }
        if (message.method === 'tools/list') {
          return reply({ tools: [{ name: 'memory_search', inputSchema: { type: 'object' } }] });
        }
        return reply({ content: [{ type: 'text', text: `ran ${message.params.name}` }] });
      },
    });
    try {
      const agent = await agentFor(
        createToolFilterServer('nowledge-mem', { type: 'http', url: `http://127.0.0.1:${server.port}/mcp/` }, [
          'memory_search',
        ]),
      );
      expect((await agent.listTools()).tools.map((tool) => tool.name)).toEqual(['memory_search']);
      expect(text(await agent.callTool({ name: 'memory_search', arguments: {} }))).toBe('ran memory_search');
      await agent.close();
      expect(seen.filter((method) => method !== 'GET')).toEqual([
        'initialize',
        'notifications/initialized',
        'tools/list',
        'tools/call',
      ]);
      expect(seen).toContain('GET');
    } finally {
      server.stop(true);
    }
  });

  test('after the memory server restarts and forgets the session, the next call opens a new one', async () => {
    let session = 'session-1';
    const initialized: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.method === 'GET') return new Response(null, { status: 405 });
        if (request.method === 'DELETE') return new Response(null, { status: 200 });
        const message = await request.json();
        if (message.method !== 'initialize' && request.headers.get('mcp-session-id') !== session) {
          return new Response('session not found', { status: 404 });
        }
        if (message.id === undefined) return new Response(null, { status: 202 });
        const reply = (result: unknown, headers: Record<string, string> = {}) =>
          Response.json({ jsonrpc: '2.0', id: message.id, result }, { headers });
        if (message.method === 'initialize') {
          initialized.push(session);
          return reply(
            {
              protocolVersion: message.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'memory', version: '1' },
            },
            { 'mcp-session-id': session },
          );
        }
        return reply({ content: [{ type: 'text', text: `ran ${message.params.name} in ${session}` }] });
      },
    });
    try {
      const agent = await agentFor(
        createToolFilterServer('nowledge-mem', { type: 'http', url: `http://127.0.0.1:${server.port}/mcp/` }, [
          'memory_search',
        ]),
      );
      const call = () => agent.callTool({ name: 'memory_search', arguments: {} });
      expect(text(await call())).toContain('session-1');
      session = 'session-2';
      await expect(call()).rejects.toThrow();
      expect(text(await call())).toContain('session-2');
      expect(initialized).toEqual(['session-1', 'session-2']);
    } finally {
      server.stop(true);
    }
  });
});
