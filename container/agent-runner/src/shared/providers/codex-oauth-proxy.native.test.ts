import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ProviderEvent } from './types.js';

type Seen = {
  encoding: string | null;
  path: string;
  authorization: string | null;
  account: string | null;
  texts: string[];
};

function syntheticChatgptLogin(codexHome: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const token = `${part({ alg: 'none' })}.${part({
    exp: 4102444800,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-legacy-fixture', chatgpt_plan_type: 'plus' },
  })}.fixture`;
  fs.writeFileSync(
    path.join(codexHome, 'auth.json'),
    JSON.stringify({
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: {
        id_token: token,
        access_token: token,
        refresh_token: 'rt-legacy-fixture',
        account_id: 'acct-legacy-fixture',
      },
      last_refresh: new Date().toISOString(),
    }),
  );
  return token;
}

test.skipIf(process.env.NANOCLAW_TEST_NATIVE_CODEX !== '1')(
  'native Codex runs a ChatGPT-login thread through the codex-oauth outlet with only the container bearer',
  async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-oauth-proxy-native-'));
    const codexHome = path.join(home, '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    const seen: Seen[] = [];
    let step = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const raw = new Uint8Array(await request.arrayBuffer());
        const encoding = request.headers.get('content-encoding');
        const decoded =
          encoding === 'zstd' ? Bun.zstdDecompressSync(raw) : encoding === 'gzip' ? Bun.gunzipSync(raw) : raw;
        const texts = new TextDecoder().decode(decoded).match(/QUESTION-[A-Z]+/g) ?? [];
        seen.push({
          encoding,
          path: `${request.method} ${url.pathname}`,
          authorization: request.headers.get('authorization'),
          account: request.headers.get('chatgpt-account-id'),
          texts,
        });
        if (request.method === 'GET' && url.pathname === '/codex-oauth/responses') {
          return new Response('HTTP only', { status: 426 });
        }
        if (request.method !== 'POST' || !url.pathname.endsWith('/responses')) {
          return new Response('{"models":[]}', { headers: { 'Content-Type': 'application/json' } });
        }
        step += 1;
        const item = {
          id: `msg_${step}`,
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: `reply ${step}` }],
        };
        const events = [
          { type: 'response.created', response: { id: `resp_${step}` } },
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
    const realCodex = Bun.which('codex')!;
    const legacyBin = path.join(home, 'legacy-bin');
    fs.mkdirSync(legacyBin);
    fs.writeFileSync(
      path.join(legacyBin, 'codex'),
      `#!/bin/sh\nexec "${realCodex}" "$@" -c 'openai_base_url="http://127.0.0.1:${server.port}/legacy"'\n`,
      { mode: 0o755 },
    );
    const { CodexProvider } = await import('./codex.js');
    const saved = { ...process.env };
    const cwd = path.join(home, 'agent');
    fs.mkdirSync(cwd);
    const provider = new CodexProvider({ env: { CODEX_MODEL: 'gpt-5.4' } });
    async function turn(
      prompt: string,
      continuation?: string,
    ): Promise<{ events: ProviderEvent[]; continuation: string }> {
      const query = provider.query({ prompt, cwd, continuation, systemContext: { instructions: 'FIXTURE' } });
      const events: ProviderEvent[] = [];
      let current = continuation;
      for await (const event of query.events) {
        events.push(event);
        if (event.type === 'init') current = event.continuation;
        if (event.type === 'result') break;
      }
      query.end();
      return { events, continuation: current! };
    }

    try {
      Object.assign(process.env, {
        HOME: home,
        CODEX_HOME: codexHome,
        PATH: `${legacyBin}${path.delimiter}${saved.PATH}`,
        HTTPS_PROXY: 'http://127.0.0.1:1',
        HTTP_PROXY: 'http://127.0.0.1:1',
        NO_PROXY: '127.0.0.1,localhost',
      });
      const legacyToken = syntheticChatgptLogin(codexHome);
      const first = await turn('QUESTION-ONE');
      expect(seen.at(-1)).toMatchObject({
        path: 'POST /legacy/responses',
        authorization: `Bearer ${legacyToken}`,
        account: 'acct-legacy-fixture',
      });

      fs.rmSync(path.join(codexHome, 'auth.json'));
      Object.assign(process.env, {
        PATH: saved.PATH,
        OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/codex-oauth`,
        OPENAI_API_KEY: 'container-bearer-fixture',
      });
      const resumed = await turn('QUESTION-TWO', first.continuation);
      expect(resumed.continuation).toBe(first.continuation);
      const fresh = await turn('QUESTION-THREE');

      const afterSwitch = seen.slice(seen.findIndex((request) => request.texts.includes('QUESTION-TWO')));
      expect(afterSwitch.length).toBeGreaterThan(1);
      for (const request of afterSwitch) {
        expect(request.path.startsWith('POST /codex-oauth/') || request.path.startsWith('GET /codex-oauth/')).toBe(
          true,
        );
        expect(request.authorization).toBe('Bearer container-bearer-fixture');
        expect(request.account).toBeNull();
      }
      expect(afterSwitch.find((request) => request.texts.includes('QUESTION-TWO'))!.texts).toContain('QUESTION-ONE');
      expect(fresh.events.some((event) => event.type === 'result')).toBe(true);
      expect(fs.existsSync(path.join(codexHome, 'auth.json'))).toBe(false);
      console.log(
        'codex-oauth native requests:',
        JSON.stringify(seen.map((request) => [request.path, request.encoding])),
      );
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
      server.stop(true);
      fs.rmSync(home, { recursive: true, force: true });
    }
  },
  120_000,
);
