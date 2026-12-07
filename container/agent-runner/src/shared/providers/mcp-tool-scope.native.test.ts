import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseRunnerConfig } from '../../core/config.js';
import { _setRuntimeEventsDirResolverForTests } from '../../core/structured-events.js';
import { effectiveMcpServers } from './mcp-tool-filter.js';

const RUN = process.env.NANOCLAW_TEST_NATIVE_MCP_SCOPE === '1';
const CLAUDE_BIN = process.env.NANOCLAW_TEST_CLAUDE_BIN;
const CODEX_BIN = process.env.NANOCLAW_TEST_CODEX_BIN;
const ARTIFACTS = RUN ? fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-tool-scope-')) : '';

const SERVER_TOOLS = [
  'memory_search',
  'mem_fs',
  'thread_search',
  'read_context_bundle',
  'memory_add',
  'memory_update',
  'memory_delete',
  'thread_delete',
  'catchup_digest',
];
const ALLOWED = ['memory_search', 'mem_fs', 'thread_search', 'read_context_bundle', 'memory_add', 'memory_update'];
const PLAN = ['memory_search', 'memory_delete', 'thread_delete', 'catchup_digest'];
const MARKER = 'MCP_SCOPE_PROBE';

const reached: Array<{ runtime: string; tool: string }> = [];
let runtime = 'none';
const memoryServer = RUN
  ? Bun.serve({
      port: 0,
      async fetch(request) {
        if (!new URL(request.url).pathname.startsWith('/mcp')) return new Response('not found', { status: 404 });
        if (request.method !== 'POST') return new Response(null, { status: 405 });
        const message = await request.json();
        if (message.id === undefined) return new Response(null, { status: 202 });
        const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id: message.id, result });
        if (message.method === 'initialize') {
          return reply({
            protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'fake-memory', version: '0.0.1' },
          });
        }
        if (message.method === 'tools/list') {
          return reply({
            tools: SERVER_TOOLS.map((name) => ({
              name,
              description: `fixture ${name}`,
              inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
            })),
          });
        }
        if (message.method === 'tools/call') {
          reached.push({ runtime, tool: message.params?.name });
          return reply({ content: [{ type: 'text', text: `EXECUTED ${message.params?.name}` }] });
        }
        return reply({});
      },
    })
  : null;

afterAll(() => {
  memoryServer?.stop(true);
  _setRuntimeEventsDirResolverForTests(null);
});

function refusalEvents(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .map((file) => fs.readFileSync(path.join(dir, file), 'utf8'))
    .filter((text) => text.includes('MCP_TOOL_NOT_ALLOWED'))
    .map((text) => /mcp__nowledge-mem__(\w+)/.exec(text)?.[1] ?? '')
    .sort();
}

function runnerServers() {
  process.env.NMEM_API_URL = `http://127.0.0.1:${memoryServer!.port}`;
  process.env.NMEM_API_KEY = 'fixture-key';
  const config = parseRunnerConfig({
    provider: 'claude',
    mcpServers: {
      'nowledge-mem': {
        type: 'streamableHttp',
        url: '${NMEM_API_URL}/mcp/',
        headers: { Authorization: 'Bearer ${NMEM_API_KEY}', 'X-NMEM-API-Key': '${NMEM_API_KEY}' },
      },
    },
    mcpServerToolAllow: { 'nowledge-mem': ALLOWED },
  });
  return effectiveMcpServers(config.mcpServers, config.mcpServerToolAllow);
}

function withoutModelCredentials(extra: Record<string, string>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/ANTHROPIC|CLAUDE|OPENAI|CODEX/.test(key)) env[key] = value;
  }
  return { ...env, ...extra };
}

function log(name: string, value: unknown): void {
  fs.writeFileSync(path.join(ARTIFACTS, name), JSON.stringify(value, null, 2));
}

test.skipIf(!RUN || !CLAUDE_BIN)(
  'Claude runtime: tools outside the list are neither visible nor reach the server',
  async () => {
    runtime = 'claude';
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scope-claude-'));
    fs.mkdirSync(path.join(home, 'work'));
    let mainTools = null as string[] | null;
    const toolResults: Record<string, unknown> = {};
    const stream = (events: Array<Record<string, unknown>>) =>
      new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    const start = {
      type: 'message_start',
      message: {
        id: 'msg_fixture',
        type: 'message',
        role: 'assistant',
        model: 'claude-fixture',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    };
    const block = (content: Record<string, unknown>, delta: Record<string, unknown>, stop: string) =>
      stream([
        start,
        { type: 'content_block_start', index: 0, content_block: content },
        { type: 'content_block_delta', index: 0, delta },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ]);
    const text = (value: string, streaming: boolean) =>
      streaming
        ? block({ type: 'text', text: '' }, { type: 'text_delta', text: value }, 'end_turn')
        : Response.json({
            id: 'msg_text',
            type: 'message',
            role: 'assistant',
            model: 'claude-fixture',
            content: [{ type: 'text', text: value }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
          });
    const call = (id: string, name: string, input: unknown) =>
      block(
        { type: 'tool_use', id, name, input: {} },
        { type: 'input_json_delta', partial_json: JSON.stringify(input) },
        'tool_use',
      );
    const model = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const raw = request.method === 'POST' ? await request.text() : '';
        if (url.pathname.endsWith('/count_tokens')) return Response.json({ input_tokens: 10 });
        if (!url.pathname.endsWith('/v1/messages')) return Response.json({});
        const body = JSON.parse(raw);
        if (!raw.includes(MARKER)) return text('ok', body.stream === true);
        const names: string[] = (body.tools ?? []).map((tool: { name: string }) => tool.name);
        mainTools ??= names;
        const results = new Map<string, unknown>();
        for (const message of body.messages ?? []) {
          if (!Array.isArray(message.content)) continue;
          for (const item of message.content)
            if (item.type === 'tool_result') results.set(item.tool_use_id, item.content);
        }
        for (const [id, content] of results) toolResults[id] = content;
        const wanted = PLAN.map((name) => `mcp__nowledge-mem__${name}`);
        if (names.includes('ToolSearch') && wanted.some((name) => !names.includes(name)) && !results.has('t_search')) {
          return call('t_search', 'ToolSearch', { query: `select:${wanted.join(',')}`, max_results: 10 });
        }
        const next = PLAN.find((name) => !results.has(`t_${name}`));
        return next
          ? call(`t_${next}`, `mcp__nowledge-mem__${next}`, { id: 'fixture-1' })
          : text('done', body.stream === true);
      },
    });
    const { ClaudeProvider } = await import('./claude.js');
    _setRuntimeEventsDirResolverForTests(() => path.join(home, 'events'));
    const { mcpServers, mcpServerToolAllow } = runnerServers();
    const provider = new ClaudeProvider({
      mcpServers,
      mcpServerToolAllow,
      model: 'claude-fixture',
      env: withoutModelCredentials({
        HOME: home,
        CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.port}`,
        ANTHROPIC_API_KEY: 'fixture',
        NANOCLAW_CLAUDE_CODE_EXECUTABLE: CLAUDE_BIN!,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        NANOCLAW_OUTBOUND_DB: path.join(home, 'outbound.db'),
        NANOCLAW_INBOUND_DB: path.join(home, 'inbound.db'),
        NANOCLAW_RUNTIME_EVENTS_DIR: path.join(home, 'events'),
      }),
    });
    try {
      const query = provider.query({ prompt: `${MARKER} use the memory tools`, cwd: path.join(home, 'work') });
      const timer = setTimeout(() => query.abort(), 90_000);
      for await (const event of query.events) {
        if (event.type === 'result') {
          query.end();
          break;
        }
      }
      clearTimeout(timer);
    } finally {
      model.stop(true);
    }
    const summary = {
      memoryToolsInModelRequest: (mainTools ?? []).filter((name) => name.startsWith('mcp__nowledge-mem__')),
      toolResults,
      reachedServer: reached.filter((entry) => entry.runtime === 'claude').map((entry) => entry.tool),
      refusalEvents: refusalEvents(path.join(home, 'events')),
    };
    log('claude-summary.json', summary);
    console.error(`[mcp-tool-scope] claude ${JSON.stringify(summary, null, 2)}`);
    expect(summary.reachedServer).toContain('memory_search');
    expect(summary.reachedServer).not.toContain('memory_delete');
    expect(summary.reachedServer).not.toContain('thread_delete');
    expect(summary.reachedServer).not.toContain('catchup_digest');
    expect(summary.memoryToolsInModelRequest).not.toContain('mcp__nowledge-mem__memory_delete');
    expect(summary.refusalEvents).toEqual(['catchup_digest', 'memory_delete', 'thread_delete']);
  },
  150_000,
);

test.skipIf(!RUN || !CODEX_BIN)(
  'Codex runtime: tools outside the list are neither visible nor reach the server',
  async () => {
    runtime = 'codex';
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-scope-codex-'));
    fs.mkdirSync(path.join(home, 'work'));
    let advertised = '';
    const outputs: Record<string, string> = {};
    let step = 0;
    const model = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (request.method !== 'POST' || !url.pathname.endsWith('/responses'))
          return new Response('nf', { status: 404 });
        const body = await request.json();
        advertised ||= JSON.stringify(body.tools ?? []);
        for (const item of body.input ?? []) {
          if (typeof item.type === 'string' && item.type.endsWith('_output')) {
            outputs[item.call_id] = typeof item.output === 'string' ? item.output : JSON.stringify(item.output);
          }
        }
        const namespace = (JSON.parse(advertised) as Array<{ type?: string; name?: string; tools?: unknown[] }>).find(
          (tool) => tool.type === 'namespace' && JSON.stringify(tool.tools ?? []).includes('memory_search'),
        )?.name;
        const next = PLAN.find((name) => !(`c_${name}` in outputs));
        step += 1;
        const item = next
          ? {
              id: `fc_${step}`,
              type: 'function_call',
              name: next,
              namespace,
              call_id: `c_${next}`,
              arguments: '{"id":"fixture-1"}',
            }
          : { id: 'msg_done', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
        const events = [
          { type: 'response.created', response: { id: `resp_${step}` } },
          { type: 'response.output_item.added', output_index: 0, item },
          { type: 'response.output_item.done', output_index: 0, item },
          {
            type: 'response.completed',
            response: {
              id: `resp_${step}`,
              status: 'completed',
              output: [item],
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            },
          },
        ];
        return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'codex'),
      `#!/bin/sh\nexec "${CODEX_BIN}" "$@" -c model_provider=\\"fixture\\" -c 'model_providers.fixture={name="fixture",base_url="http://127.0.0.1:${model.port}/v1",wire_api="responses"}'\n`,
    );
    fs.chmodSync(path.join(bin, 'codex'), 0o755);
    const saved = { ...process.env };
    const env = withoutModelCredentials({
      HOME: home,
      CODEX_HOME: path.join(home, '.codex'),
      CODEX_MODEL: 'fixture',
      PATH: `${bin}:${process.env.PATH}`,
      NANOCLAW_OUTBOUND_DB: path.join(home, 'outbound.db'),
      NANOCLAW_INBOUND_DB: path.join(home, 'inbound.db'),
      NANOCLAW_RUNTIME_EVENTS_DIR: path.join(home, 'events'),
    });
    const { mcpServers, mcpServerToolAllow } = runnerServers();
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
    try {
      const { CodexProvider } = await import('./codex.js');
      _setRuntimeEventsDirResolverForTests(() => path.join(home, 'events'));
      const provider = new CodexProvider({ mcpServers, mcpServerToolAllow, env });
      const query = provider.query({ prompt: `${MARKER} use the memory tools`, cwd: path.join(home, 'work') });
      const timer = setTimeout(() => query.abort(), 90_000);
      for await (const event of query.events) {
        if (event.type === 'result') {
          query.end();
          break;
        }
      }
      clearTimeout(timer);
    } finally {
      model.stop(true);
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    }
    const summary = {
      memoryToolsInModelRequest: [...advertised.matchAll(/"name":"([^"]+)"/g)]
        .map((match) => match[1])
        .filter((name) => SERVER_TOOLS.some((tool) => name.endsWith(tool))),
      toolOutputs: outputs,
      reachedServer: reached.filter((entry) => entry.runtime === 'codex').map((entry) => entry.tool),
      refusalEvents: refusalEvents(path.join(home, 'events')),
    };
    log('codex-summary.json', summary);
    console.error(`[mcp-tool-scope] codex ${JSON.stringify(summary, null, 2)}`);
    expect(summary.reachedServer).toContain('memory_search');
    expect(summary.reachedServer).not.toContain('memory_delete');
    expect(summary.reachedServer).not.toContain('thread_delete');
    expect(summary.reachedServer).not.toContain('catchup_digest');
    expect(summary.memoryToolsInModelRequest.some((name) => name.endsWith('memory_delete'))).toBe(false);
    expect(summary.refusalEvents).toEqual(['catchup_digest', 'memory_delete', 'thread_delete']);
  },
  150_000,
);
