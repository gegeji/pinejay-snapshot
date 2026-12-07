import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { SDKMessage, Options } from '@anthropic-ai/claude-agent-sdk';
import { runStructuredTurn } from '../../shared/model-turn/structured-turn.js';
import { runCodexStructuredTurn } from '../../shared/model-turn/codex-structured-turn.js';
import { createCodexOauthOutletHandler } from '../../shared/credentials/codex-oauth-outlet.js';
import { createCredentialProxyHandler } from '../../shared/credentials/credential-proxy.js';
import { describe, expect, it, vi } from 'vitest';
import { lookupContainerBearer, markHostTurnActivity, registerHostTurnBearer } from '../container/container-bearers.js';
import { createHostModelCapabilities, hostOutletUrl } from './host-model.js';

describe('createHostModelCapabilities', () => {
  it('runs the turn with a bearer of its own and releases it afterwards, also on failure', async () => {
    const release = vi.fn();
    const registerBearer = vi.fn(() => ({ bearer: 'turn-bearer', release }));
    const seen: Array<Record<string, string>> = [];
    const run = vi.fn(async (request: { env: (dir: string) => Record<string, string> }) => {
      seen.push(request.env('/scratch'));
      return { ok: true };
    });
    const models = createHostModelCapabilities({
      baseUrl: 'http://127.0.0.1:3001/claude-oauth',
      env: () => ({ PATH: '/usr/bin', HOME: 'host-home', CLAUDE_CODE_OAUTH_TOKEN: 'real-token' }),
      registerBearer,
      run: run as never,
    });
    const request = { label: 'test turn', model: 'claude-haiku-5-5', prompt: 'p', schema: {}, timeoutMs: 1000 };
    await expect(models.structuredTurn('group-a', request)).resolves.toEqual({ ok: true });
    expect(registerBearer).toHaveBeenCalledWith(
      {
        agentGroupId: 'group-a',
        sessionId: expect.stringMatching(/^host-turn:/),
      },
      expect.any(Function),
    );
    expect(seen[0]).toEqual(
      expect.objectContaining({
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3001/claude-oauth',
        CLAUDE_CODE_OAUTH_TOKEN: 'turn-bearer',
        HOME: '/scratch',
        PATH: '/usr/bin',
      }),
    );
    expect(release).toHaveBeenCalledTimes(1);

    run.mockRejectedValueOnce(new Error('upstream'));
    await expect(models.structuredTurn('group-a', request)).rejects.toThrow('upstream');
    expect(release).toHaveBeenCalledTimes(2);
  });

  it('runs a Codex turn through the codex-oauth outlet on a bearer of its own, with low effort unless asked otherwise', async () => {
    const release = vi.fn();
    const registerBearer = vi.fn(() => ({ bearer: 'turn-bearer', release }));
    const runCodex = vi.fn(async () => ({ sentences: [] }));
    const models = createHostModelCapabilities({
      codexBaseUrl: 'http://127.0.0.1:3001/codex-oauth',
      egressProxy: undefined,
      env: () => ({ PATH: '/usr/bin' }),
      registerBearer,
      runCodex: runCodex as never,
    });
    const request = {
      label: 'check',
      runtime: 'codex' as const,
      model: 'gpt-5.6-terra',
      prompt: 'p',
      schema: {},
      timeoutMs: 1000,
    };
    await expect(models.structuredTurn('group-a', request)).resolves.toEqual({ sentences: [] });
    expect(runCodex).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt-5.6-terra',
        reasoningEffort: 'low',
        images: [],
        prompt: 'p',
        credential: { baseUrl: 'http://127.0.0.1:3001/codex-oauth', bearer: 'turn-bearer' },
      }),
    );
    expect(runCodex).not.toHaveBeenCalledWith(expect.objectContaining({ authFile: expect.anything() }));
    expect(registerBearer).toHaveBeenCalledWith(
      {
        agentGroupId: 'group-a',
        sessionId: expect.stringMatching(/^host-turn:/),
      },
      expect.any(Function),
    );
    expect(release).toHaveBeenCalledTimes(1);
    await models.structuredTurn('group-a', { ...request, reasoningEffort: 'medium' });
    expect(runCodex).toHaveBeenLastCalledWith(expect.objectContaining({ reasoningEffort: 'medium' }));

    runCodex.mockRejectedValueOnce(new Error('upstream'));
    await expect(models.structuredTurn('group-a', request)).rejects.toThrow('upstream');
    expect(release).toHaveBeenCalledTimes(3);
  });

  it('keeps a quiet Codex process alive on its own proxy activity and reports the longest gap', async () => {
    vi.useFakeTimers();
    try {
      const onMaxIdleMs = vi.fn();
      let bearer: string | undefined;
      const models = createHostModelCapabilities({
        runCodex: (request) =>
          runCodexStructuredTurn({
            ...request,
            launcher: 'sample-launcher',
            spawnImpl: (_command, _args, options) => {
              bearer = options.env.CODEX_API_KEY;
              const child = new EventEmitter();
              setTimeout(() => {
                writeFileSync(join(options.cwd, 'answer.json'), '{"ok":true}');
                child.emit('close', 0);
              }, 3100);
              return child as ChildProcess;
            },
          }),
      });
      const answer = models.structuredTurn('sample-group', {
        runtime: 'codex',
        label: 'verify',
        model: 'sample',
        prompt: 'sample',
        schema: {},
        idleTimeoutMs: 1000,
        timeoutMs: 60_000,
        onMaxIdleMs,
      });
      for (const gap of [900, 800, 950]) {
        await vi.advanceTimersByTimeAsync(gap);
        markHostTurnActivity(bearer!);
      }
      await vi.advanceTimersByTimeAsync(450);
      await expect(answer).resolves.toEqual({ ok: true });
      expect(onMaxIdleMs).toHaveBeenCalledWith(950);
      expect(lookupContainerBearer(bearer!)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a silent Codex process alive while its /codex-oauth response streams through the proxy', async () => {
    const servers: http.Server[] = [];
    const listen = async (handler: http.RequestListener) => {
      const server = http.createServer(handler);
      servers.push(server);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    };
    try {
      const upstream = await listen((req, res) => {
        req.resume();
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        let sent = 0;
        const tick = setInterval(() => {
          res.write(`data: {"type":"response.output_text.delta","n":${sent}}\n\n`);
          if (++sent === 8) {
            clearInterval(tick);
            res.end();
          }
        }, 100);
      });
      const onActivity = vi.fn(markHostTurnActivity);
      const proxy = await listen(
        createCredentialProxyHandler({
          outletRegistry: { outlets: new Map() },
          resolveBearerIdentity: () => null,
          localHandlers: [
            {
              pathPrefix: '/codex-oauth',
              handler: createCodexOauthOutletHandler({
                pathPrefix: '/codex-oauth',
                tokens: {
                  access: async () => ({ accessToken: 'sample-access', accountId: null }),
                  reportRejected: () => undefined,
                },
                isAuthorized: (bearer) => lookupContainerBearer(bearer) !== null,
                upstream: `${upstream}/backend-api/codex`,
                onActivity,
              }),
            },
          ],
        }),
      );
      const onMaxIdleMs = vi.fn();
      let bearer = '';
      const models = createHostModelCapabilities({
        codexBaseUrl: `${proxy}/codex-oauth`,
        runCodex: (request) =>
          runCodexStructuredTurn({
            ...request,
            launcher: 'sample-launcher',
            spawnImpl: (_command, _args, options) => {
              bearer = options.env.CODEX_API_KEY!;
              const child = new EventEmitter();
              const req = http.request(
                `${proxy}/codex-oauth/responses`,
                { method: 'POST', headers: { authorization: `Bearer ${bearer}` } },
                (res) => {
                  res.resume();
                  res.on('end', () => {
                    writeFileSync(join(options.cwd, 'answer.json'), '{"ok":true}');
                    child.emit('close', 0);
                  });
                },
              );
              req.end('{}');
              return child as ChildProcess;
            },
          }),
      });
      await expect(
        models.structuredTurn('sample-group', {
          runtime: 'codex',
          label: 'verify',
          model: 'sample',
          prompt: 'sample',
          schema: {},
          idleTimeoutMs: 400,
          timeoutMs: 60_000,
          onMaxIdleMs,
        }),
      ).resolves.toEqual({ ok: true });
      expect(onActivity.mock.calls.length).toBeGreaterThanOrEqual(8);
      expect(new Set(onActivity.mock.calls.map(([seen]) => seen))).toEqual(new Set([bearer]));
      expect(onMaxIdleMs.mock.calls[0]![0]).toBeLessThan(400);
      expect(lookupContainerBearer(bearer)).toBeNull();
    } finally {
      await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    }
  });

  it.each(['low', 'medium', undefined] as const)(
    'passes Claude effort %s through to SDK query options',
    async (reasoningEffort) => {
      const seen: Options[] = [];
      const models = createHostModelCapabilities({
        run: (request) =>
          runStructuredTurn({
            ...request,
            queryImpl: async function* ({ options }) {
              seen.push(options);
              yield { type: 'result', subtype: 'success', structured_output: { ok: true } } as SDKMessage;
            },
          }),
      });
      await models.structuredTurn('sample-group', {
        label: 'verify',
        model: 'sample',
        prompt: 'sample',
        schema: {},
        timeoutMs: 1000,
        ...(reasoningEffort && { reasoningEffort }),
      });
      expect(seen).toHaveLength(1);
      if (reasoningEffort) expect(seen[0]).toHaveProperty('effort', reasoningEffort);
      else expect(seen[0]).not.toHaveProperty('effort');
    },
  );

  it('attributes upstream activity only to its live Host turn', () => {
    const identity = { agentGroupId: 'sample', sessionId: 'sample' };
    const first = vi.fn();
    const other = vi.fn();
    const a = registerHostTurnBearer(identity, first);
    const b = registerHostTurnBearer(identity, other);
    try {
      markHostTurnActivity(a.bearer);
      expect(first).toHaveBeenCalledTimes(1);
      expect(other).not.toHaveBeenCalled();
      a.release();
      markHostTurnActivity(a.bearer);
      markHostTurnActivity(b.bearer);
      expect(first).toHaveBeenCalledTimes(1);
      expect(other).toHaveBeenCalledTimes(1);
      expect(lookupContainerBearer(a.bearer)).toBeNull();
    } finally {
      a.release();
      b.release();
    }
  });

  it('reaches a wildcard-bound proxy on loopback', () => {
    expect(hostOutletUrl('0.0.0.0', 3001, 'claude-oauth')).toBe('http://127.0.0.1:3001/claude-oauth');
    expect(hostOutletUrl('::1', 3001, 'codex-oauth')).toBe('http://[::1]:3001/codex-oauth');
  });
});
