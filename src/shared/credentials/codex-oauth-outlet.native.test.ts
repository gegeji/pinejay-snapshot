import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { createCodexOauthOutletHandler } from './codex-oauth-outlet.js';
import { CodexOauthTokens } from './codex-oauth-tokens.js';
import { createCredentialProxyHandler } from './credential-proxy.js';
import { runCodexStructuredTurn, type CodexTurnSpawn } from '../model-turn/codex-structured-turn.js';
import { spawn } from 'node:child_process';

const RUN = process.env.NANOCLAW_TEST_NATIVE_CODEX === '1';

function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none', typ: 'JWT' })}.${part(claims)}.fixture`;
}

const ACCOUNT_ID = 'acct-native-fixture';
const ACCESS_TOKEN = jwt({ exp: 4102444800, 'https://api.openai.com/auth': { chatgpt_account_id: ACCOUNT_ID } });
const REFRESH_TOKEN = 'rt-native-fixture';
const TURN_BEARER = 'host-turn-bearer-native';
const ALLOWED_UPSTREAM = new Set(['POST /backend-api/codex/responses', 'GET /backend-api/codex/models']);

const servers: http.Server[] = [];
const upstreamRequests: Array<{ line: string; authorization?: string; account?: string; raw: string }> = [];
const leaksSeenByCodex: string[] = [];
let codexHome = '';
let root = '';

async function listen(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return `http://127.0.0.1:${address.port}`;
}

function scanForSecrets(dir: string): void {
  if (!dir || !fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const text = fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8');
    for (const secret of [ACCESS_TOKEN, REFRESH_TOKEN, ACCOUNT_ID]) {
      if (text.includes(secret)) leaksSeenByCodex.push(path.join(entry.parentPath, entry.name));
    }
  }
}

function sse(events: unknown[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
}

let proxyUrl = '';

beforeAll(async () => {
  if (!RUN) return;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-oauth-native-'));
  const authFile = path.join(root, 'auth.json');
  fs.writeFileSync(
    authFile,
    JSON.stringify({
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: {
        id_token: ACCESS_TOKEN,
        access_token: ACCESS_TOKEN,
        refresh_token: REFRESH_TOKEN,
        account_id: ACCOUNT_ID,
      },
      last_refresh: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
  const upstream = await listen((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      upstreamRequests.push({
        line: `${req.method} ${new URL(req.url ?? '/', 'http://x').pathname}`,
        authorization: req.headers.authorization,
        account: req.headers['chatgpt-account-id'] as string | undefined,
        raw: JSON.stringify(req.headers) + Buffer.concat(chunks).toString('utf8'),
      });
      scanForSecrets(codexHome);
      if (req.method === 'POST' && req.url?.endsWith('/responses')) {
        const item = {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '{"ok":true}' }],
        };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          sse([
            { type: 'response.created', response: { id: 'resp_1' } },
            { type: 'response.output_item.added', output_index: 0, item },
            { type: 'response.output_item.done', output_index: 0, item },
            {
              type: 'response.completed',
              response: {
                id: 'resp_1',
                status: 'completed',
                output: [item],
                usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
              },
            },
          ]),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"models":[]}');
    });
  });
  const outlet = createCodexOauthOutletHandler({
    pathPrefix: '/codex-oauth',
    tokens: new CodexOauthTokens({ authFile }),
    isAuthorized: (bearer) => bearer === TURN_BEARER,
    upstream: `${upstream}/backend-api/codex`,
  });
  proxyUrl = await listen(
    createCredentialProxyHandler({
      outletRegistry: { outlets: new Map() },
      resolveBearerIdentity: () => null,
      localHandlers: [{ pathPrefix: '/codex-oauth', handler: outlet }],
    }),
  );
});

afterAll(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!RUN)('real Codex through the codex-oauth outlet', () => {
  test('the upstream gets the real token and account id while Codex only ever holds its proxy bearer', async () => {
    let spawnedEnv: Record<string, string> = {};
    let spawnedArgs: string[] = [];
    const spawnImpl: CodexTurnSpawn = (command, args, options) => {
      spawnedEnv = options.env;
      spawnedArgs = args;
      codexHome = options.env.CODEX_HOME!;
      return spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      });
    };

    const answer = await runCodexStructuredTurn({
      label: 'native outlet check',
      model: 'gpt-native-fixture',
      reasoningEffort: 'low',
      prompt: 'Answer with ok.',
      images: [],
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        required: ['ok'],
        additionalProperties: false,
      },
      credential: { baseUrl: `${proxyUrl}/codex-oauth`, bearer: TURN_BEARER },
      env: { PATH: process.env.PATH },
      timeoutMs: 90_000,
      scratchPrefix: 'codex-oauth-native-turn-',
      spawnImpl,
    });

    expect(answer).toEqual({ ok: true });
    const modelCalls = upstreamRequests.filter((request) => request.line === 'POST /backend-api/codex/responses');
    expect(modelCalls.length).toBeGreaterThan(0);
    for (const request of upstreamRequests) {
      expect(ALLOWED_UPSTREAM.has(request.line)).toBe(true);
      expect(request.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
      expect(request.account).toBe(ACCOUNT_ID);
      expect(request.raw).not.toContain(TURN_BEARER);
    }
    const codexSide = JSON.stringify({ spawnedEnv, spawnedArgs });
    for (const secret of [ACCESS_TOKEN, REFRESH_TOKEN, ACCOUNT_ID]) expect(codexSide).not.toContain(secret);
    expect(spawnedEnv.CODEX_API_KEY).toBe(TURN_BEARER);
    expect(leaksSeenByCodex).toEqual([]);
  }, 120_000);
});
