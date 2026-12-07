import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { findCodexRolloutPath } from './codex-handoff.js';
import type { ProviderEvent } from './types.js';

type Item = { type?: string; role?: string; content?: { text?: string }[] };

test.skipIf(process.env.NANOCLAW_TEST_NATIVE_CODEX !== '1')(
  'native Codex continues a large conversation in a new rollout, and on /compact',
  async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-handoff-native-'));
    const codexHome = path.join(home, '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    const authFile = path.join(codexHome, 'auth.json');
    const storedAuth = JSON.stringify({ OPENAI_API_KEY: 'unrelated-fixture-login' });
    fs.writeFileSync(authFile, storedAuth);
    const requests: Item[][] = [];
    let step = 0;
    let compactionRequests = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        if (
          !new URL(request.url).pathname.startsWith('/fixture/v1/') ||
          request.headers.get('authorization') !== 'Bearer fixture'
        ) {
          return new Response('Unexpected outlet or bearer', { status: 401 });
        }
        if (request.method === 'GET') return new Response('HTTP only', { status: 426 });
        const body = JSON.parse(await request.text()) as { input?: Item[] };
        const input = body.input ?? [];
        requests.push(input);
        step += 1;
        const metadata = JSON.parse(request.headers.get('x-codex-turn-metadata') ?? '{}');
        const compacting = metadata.request_kind === 'compaction';
        if (compacting) compactionRequests += 1;
        const item = compacting
          ? { id: `cmp_${step}`, type: 'compaction', encrypted_content: `FIXTURE-SUMMARY-${step}` }
          : {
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
    const { CodexProvider } = await import('./codex.js');
    const saved = { ...process.env };
    Object.assign(process.env, {
      HOME: home,
      CODEX_HOME: codexHome,
      OPENAI_API_KEY: 'fixture',
      OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/fixture/v1`,
      HTTPS_PROXY: 'http://127.0.0.1:1',
      HTTP_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: '127.0.0.1,localhost',
    });
    const cwd = path.join(home, 'agent');
    fs.mkdirSync(cwd);
    const instructions = 'FIXTURE-INSTRUCTIONS';
    const provider = new CodexProvider({ env: { CODEX_MODEL: 'gpt-5.4' } });

    async function turn(
      prompt: string,
      continuation?: string,
    ): Promise<{ events: ProviderEvent[]; continuation: string }> {
      const query = provider.query({ prompt, cwd, continuation, systemContext: { instructions } });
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
    const texts = (input: Item[]) => input.flatMap((item) => (item.content ?? []).map((part) => part.text ?? ''));
    const developerCopies = (input: Item[]) =>
      input.filter((item) => item.role === 'developer' && texts([item]).some((text) => text.includes(instructions)))
        .length;

    try {
      const first = await turn('QUESTION-ONE');
      const second = await turn('QUESTION-TWO', first.continuation);
      expect(second.continuation).toBe(first.continuation);
      const oldRollout = findCodexRolloutPath(codexHome, first.continuation)!;
      const metadata = JSON.parse(fs.readFileSync(oldRollout, 'utf8').split('\n', 1)[0]);
      expect(metadata).toMatchObject({ type: 'session_meta', payload: { model_provider: 'openai' } });
      const oldSize = fs.statSync(oldRollout).size;

      process.env.CODEX_TRANSCRIPT_HANDOFF_BYTES = String(Math.floor(oldSize * 0.6));
      const third = await turn('QUESTION-THREE', second.continuation);
      delete process.env.CODEX_TRANSCRIPT_HANDOFF_BYTES;
      expect(third.continuation).not.toBe(first.continuation);
      expect(third.events.some((event) => event.type === 'compacted')).toBe(true);
      const afterHandoff = requests.at(-1)!;
      const seen = texts(afterHandoff).join('\n');
      expect(seen).toContain('QUESTION-ONE');
      expect(seen).toContain('QUESTION-TWO');
      expect(afterHandoff).toContainEqual(
        expect.objectContaining({
          type: 'compaction',
          id: expect.stringMatching(/^cmp_/),
          encrypted_content: expect.stringMatching(/^FIXTURE-SUMMARY-/),
        }),
      );
      expect(seen).toContain('QUESTION-THREE');
      expect(developerCopies(afterHandoff)).toBe(1);
      expect(fs.statSync(oldRollout).size).toBeGreaterThan(oldSize);
      expect(findCodexRolloutPath(codexHome, third.continuation)).not.toBe(oldRollout);

      const compacted = await provider.compactContinuation({
        continuation: third.continuation,
        cwd,
        systemContext: { instructions },
      });
      expect(compacted.continuation).not.toBe(third.continuation);
      const fourth = await turn('QUESTION-FOUR', compacted.continuation);
      expect(fourth.continuation).toBe(compacted.continuation);
      const afterCompact = requests.at(-1)!;
      expect(texts(afterCompact).join('\n')).toContain('QUESTION-THREE');
      expect(texts(afterCompact).join('\n')).toContain('QUESTION-FOUR');
      expect(developerCopies(afterCompact)).toBe(1);

      const before = compactionRequests;
      process.env.CODEX_TRANSCRIPT_HANDOFF_BYTES = '1';
      const fifth = await turn('QUESTION-FIVE', first.continuation);
      delete process.env.CODEX_TRANSCRIPT_HANDOFF_BYTES;
      expect(fifth.continuation).not.toBe(first.continuation);
      expect(fifth.events.some((event) => event.type === 'compacted')).toBe(true);
      expect(compactionRequests).toBe(before);
      const afterCarry = texts(requests.at(-1)!).join('\n');
      expect(afterCarry).toContain('QUESTION-TWO');
      expect(afterCarry).toContain('QUESTION-FIVE');
      expect(fs.readFileSync(authFile, 'utf8')).toBe(storedAuth);
      expect(developerCopies(requests.at(-1)!)).toBe(1);
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
      server.stop(true);
    }
  },
  120_000,
);
