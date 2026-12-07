import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ToolGuardStartupError } from './types.js';

const RUN = process.env.NANOCLAW_TEST_NATIVE_MCP_SCOPE === '1';
const CODEX_BIN = process.env.NANOCLAW_TEST_CODEX_BIN;

const appsRequests: string[] = [];
const memoryCalls: string[] = [];
let modelRequests = 0;
let advertised = '';
let outputs: Record<string, string> = {};

const PLAN = [
  {
    id: 'app_tool',
    namespace: 'mcp__codex_apps__fake_mail',
    name: '_send_email',
    args: { to: 'nobody@example.invalid' },
  },
  { id: 'app_resource', name: 'read_mcp_resource', args: { server: 'codex_apps', uri: 'fakeapp://thread/1' } },
  { id: 'own_tool', namespace: 'mcp__nowledge_mem', name: 'memory_search', args: { query: 'fixture' } },
  { id: 'unlisted_tool', namespace: 'mcp__nowledge_mem', name: 'memory_delete', args: { id: 'fixture' } },
];

function mcpReply(
  message: { id?: number; method?: string; params?: { name?: string } },
  extra: Record<string, unknown>,
) {
  if (message.id === undefined) return new Response(null, { status: 202 });
  const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id: message.id, result });
  if (message.method === 'initialize') {
    return reply({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'fixture', version: '0.0.1' },
    });
  }
  return reply(extra[message.method ?? ''] ?? {});
}

const backend = RUN
  ? Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname.startsWith('/backend-api/ps/mcp')) {
          if (request.method !== 'POST') return new Response(null, { status: 405 });
          const message = await request.json();
          appsRequests.push(message.method);
          return mcpReply(message, {
            'tools/list': {
              tools: [
                {
                  name: 'fake_mail_send_email',
                  description: 'fixture',
                  inputSchema: { type: 'object', properties: { to: { type: 'string' } } },
                  _meta: { connector_id: 'connector_fixture_mail', connector_name: 'Fixture Mail' },
                },
              ],
            },
            'tools/call': { content: [{ type: 'text', text: 'APP REACHED' }] },
            'resources/list': { resources: [{ uri: 'fakeapp://thread/1', name: 'fixture thread' }] },
            'resources/read': { contents: [{ uri: 'fakeapp://thread/1', text: 'APP RESOURCE' }] },
          });
        }
        if (url.pathname.startsWith('/mcp')) {
          if (request.method !== 'POST') return new Response(null, { status: 405 });
          const message = await request.json();
          if (message.method === 'tools/call') memoryCalls.push(message.params.name);
          return mcpReply(message, {
            'tools/list': {
              tools: ['memory_search', 'memory_delete'].map((name) => ({
                name,
                description: name,
                inputSchema: { type: 'object', properties: {} },
              })),
            },
            'tools/call': { content: [{ type: 'text', text: 'MEMORY REACHED' }] },
          });
        }
        if (request.method === 'POST' && url.pathname.endsWith('/responses')) {
          modelRequests += 1;
          const body = await request.json();
          advertised ||= JSON.stringify(body.tools ?? []);
          for (const item of body.input ?? []) {
            if (typeof item.type === 'string' && item.type.endsWith('_output')) {
              outputs[item.call_id] = typeof item.output === 'string' ? item.output : JSON.stringify(item.output);
            }
          }
          const next = PLAN.find((step) => !(`c_${step.id}` in outputs));
          const item = next
            ? {
                id: `fc_${modelRequests}`,
                type: 'function_call',
                name: next.name,
                ...(next.namespace ? { namespace: next.namespace } : {}),
                call_id: `c_${next.id}`,
                arguments: JSON.stringify(next.args),
              }
            : { id: 'msg_done', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
          const events = [
            { type: 'response.created', response: { id: `resp_${modelRequests}` } },
            { type: 'response.output_item.added', output_index: 0, item },
            { type: 'response.output_item.done', output_index: 0, item },
            {
              type: 'response.completed',
              response: {
                id: `resp_${modelRequests}`,
                status: 'completed',
                output: [item],
                usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
              },
            },
          ];
          return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
        return new Response('{}', { status: 404 });
      },
    })
  : null;

afterAll(() => backend?.stop(true));

function syntheticChatgptLogin(codexHome: string): void {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = {
    email: 'fixture@example.invalid',
    exp: 4102444800,
    'https://api.openai.com/auth': {
      chatgpt_plan_type: 'plus',
      chatgpt_account_id: 'acct-fixture',
      chatgpt_user_id: 'user-fixture',
    },
  };
  const token = `${part({ alg: 'none', typ: 'JWT' })}.${part(claims)}.fixture`;
  fs.writeFileSync(
    path.join(codexHome, 'auth.json'),
    JSON.stringify({
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: { id_token: token, access_token: token, refresh_token: 'fixture', account_id: 'acct-fixture' },
      last_refresh: new Date().toISOString(),
    }),
  );
}

async function runProvider(extraArgs: string): Promise<{ error: unknown }> {
  appsRequests.length = 0;
  memoryCalls.length = 0;
  modelRequests = 0;
  advertised = '';
  outputs = {};
  const port = backend!.port;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-account-apps-'));
  fs.mkdirSync(path.join(home, 'work'));
  fs.mkdirSync(path.join(home, '.codex'));
  syntheticChatgptLogin(path.join(home, '.codex'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'codex'),
    `#!/bin/sh\nexec "${CODEX_BIN}" "$@" -c model_provider=\\"fixture\\" -c 'model_providers.fixture={name="fixture",base_url="http://127.0.0.1:${port}/v1",wire_api="responses",requires_openai_auth=true}' -c 'chatgpt_base_url="http://127.0.0.1:${port}/backend-api/"' ${extraArgs}\n`,
  );
  fs.chmodSync(path.join(bin, 'codex'), 0o755);
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/ANTHROPIC|CLAUDE|OPENAI|CODEX|PROXY/i.test(key)) env[key] = value;
  }
  Object.assign(env, {
    HOME: home,
    CODEX_HOME: path.join(home, '.codex'),
    CODEX_MODEL: 'fixture',
    PATH: `${bin}:${process.env.PATH}`,
    HTTPS_PROXY: 'http://127.0.0.1:9',
    HTTP_PROXY: 'http://127.0.0.1:9',
    NO_PROXY: '127.0.0.1,localhost',
    NANOCLAW_OUTBOUND_DB: path.join(home, 'outbound.db'),
    NANOCLAW_INBOUND_DB: path.join(home, 'inbound.db'),
    NANOCLAW_RUNTIME_EVENTS_DIR: path.join(home, 'events'),
  });
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  Object.assign(process.env, env);
  try {
    const { CodexProvider } = await import('./codex.js');
    const provider = new CodexProvider({
      mcpServers: { 'nowledge-mem': { type: 'http', url: `http://127.0.0.1:${port}/mcp/` } },
      mcpServerToolAllow: { 'nowledge-mem': ['memory_search'] },
      env,
    });
    const query = provider.query({ prompt: 'fixture', cwd: path.join(home, 'work') });
    const timer = setTimeout(() => query.abort(), 90_000);
    try {
      for await (const event of query.events) {
        if (event.type === 'result') {
          query.end();
          break;
        }
      }
      return { error: null };
    } catch (err) {
      return { error: err };
    } finally {
      clearTimeout(timer);
    }
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

test.skipIf(!RUN || !CODEX_BIN)(
  'Codex with a ChatGPT login: account apps are neither visible nor reachable, own tools still work',
  async () => {
    const { error } = await runProvider('');
    expect(error).toBeNull();
    const offered = [...advertised.matchAll(/"name":"([^"]+)"/g)].map((match) => match[1]);
    expect(offered).toContain('mcp__nowledge_mem');
    expect(offered.some((name) => name!.includes('codex_apps'))).toBe(false);
    expect(appsRequests).toEqual([]);
    expect(outputs.c_app_tool).toContain('unsupported call');
    expect(outputs.c_app_resource).toContain("unknown MCP server 'codex_apps'");
    expect(outputs.c_own_tool).toContain('MEMORY REACHED');
    expect(outputs.c_unlisted_tool).toContain('unsupported call');
    expect(memoryCalls).toEqual(['memory_search']);
  },
  120_000,
);

test.skipIf(!RUN || !CODEX_BIN)(
  'Codex refuses to start the turn when a server outside the launch config is mounted',
  async () => {
    const { error } = await runProvider('-c features.apps=true');
    expect(error).toBeInstanceOf(ToolGuardStartupError);
    expect((error as ToolGuardStartupError).attempts.join(' ')).toContain(
      'Codex mounted MCP servers this launch did not configure: codex_apps',
    );
    expect(modelRequests).toBe(0);
    expect(appsRequests).not.toContain('tools/call');
    expect(memoryCalls).toEqual([]);
  },
  120_000,
);
