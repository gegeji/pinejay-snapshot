import { EventEmitter } from 'events';
import http from 'http';
import https from 'https';
import type { AddressInfo } from 'net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  aiEgressAgentFor,
  aiEgressContainerEnv,
  aiEgressFetch,
  aiEgressHostPinArgs,
  assertNodeSupportsProxyEnv,
  isAiEgressHost,
  validateAiEgressConfig,
} from './ai-egress.js';

describe('isAiEgressHost', () => {
  it('matches Anthropic and OpenAI domains and their subdomains', () => {
    for (const host of ['api.anthropic.com', 'claude.ai', 'chatgpt.com', 'ab.chatgpt.com', 'API.OpenAI.com.']) {
      expect(isAiEgressHost(host)).toBe(true);
    }
  });

  it('matches only the Google speech hosts, not every Google API', () => {
    for (const host of ['texttospeech.googleapis.com', 'aiplatform.googleapis.com', 'oauth2.googleapis.com']) {
      expect(isAiEgressHost(host)).toBe(true);
    }
    expect(isAiEgressHost('generativelanguage.googleapis.com')).toBe(false);
    expect(isAiEgressHost('googleapis.com')).toBe(false);
  });

  it('matches regional Agent Platform hosts without widening to other Google APIs', () => {
    for (const host of ['us-central1-aiplatform.googleapis.com', 'europe-west4-aiplatform.googleapis.com']) {
      expect(isAiEgressHost(host)).toBe(true);
    }
    for (const host of [
      'us-central1-run.googleapis.com',
      '-aiplatform.googleapis.com',
      'us_central1-aiplatform.googleapis.com',
      'us-central1-aiplatform.googleapis.com.evil.test',
      'us-central1-aiplatform.example.com',
    ]) {
      expect(isAiEgressHost(host)).toBe(false);
    }
  });

  it('does not match unrelated or look-alike hosts', () => {
    for (const host of ['zenmux.ai', 'notanthropic.com', 'anthropic.com.evil.test', 'api.telegram.org']) {
      expect(isAiEgressHost(host)).toBe(false);
    }
  });
});

describe('when the proxy is unset', () => {
  it('adds no agent, container env or host pins', () => {
    expect(aiEgressAgentFor(new URL('https://api.anthropic.com/v1/messages'), undefined)).toBeUndefined();
    expect(aiEgressContainerEnv('host.docker.internal', undefined)).toEqual([]);
    expect(aiEgressHostPinArgs(undefined)).toEqual([]);
    expect(() => validateAiEgressConfig(undefined)).not.toThrow();
  });
});

describe('when the proxy is set', () => {
  const proxy = 'http://127.0.0.1:7890';

  it('proxies only HTTPS requests to AI hosts', () => {
    expect(aiEgressAgentFor(new URL('https://api.anthropic.com/v1/messages'), proxy)).toBeDefined();
    expect(aiEgressAgentFor(new URL('https://zenmux.ai/api/anthropic'), proxy)).toBeUndefined();
    expect(aiEgressAgentFor(new URL('http://api.anthropic.com/'), proxy)).toBeUndefined();
  });

  it('points containers at the proxy port on the Host address and keeps the Host direct', () => {
    const env = aiEgressContainerEnv('host.docker.internal', proxy);
    expect(env).toContain('HTTPS_PROXY=http://host.docker.internal:7890');
    expect(env).toContain('http_proxy=http://host.docker.internal:7890');
    expect(env).toContain('NO_PROXY=host.docker.internal,localhost,127.0.0.1,::1');
  });

  it('pins known AI hostnames to an unroutable address', () => {
    const args = aiEgressHostPinArgs(proxy);
    expect(args).toContain('--add-host=api.anthropic.com:0.0.0.0');
    expect(args).toContain('--add-host=chatgpt.com:0.0.0.0');
  });

  it('rejects a proxy URL that is not http://host:port', () => {
    expect(() => validateAiEgressConfig('socks5://127.0.0.1:7891')).toThrow(/http:\/\/host:port/);
    expect(() => validateAiEgressConfig('not a url')).toThrow(/not a URL/);
  });
});

describe('assertNodeSupportsProxyEnv', () => {
  it('accepts Node 24.5 and later, rejects older versions', () => {
    expect(() => assertNodeSupportsProxyEnv('24.5.0')).not.toThrow();
    expect(() => assertNodeSupportsProxyEnv('25.0.0')).not.toThrow();
    expect(() => assertNodeSupportsProxyEnv('24.4.1')).toThrow(/24\.5\+/);
    expect(() => assertNodeSupportsProxyEnv('22.23.2')).toThrow(/24\.5\+/);
  });
});

describe('aiEgressFetch', () => {
  let server: http.Server | undefined;
  afterEach(async () => {
    vi.unstubAllGlobals();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  it('uses global fetch when the proxy is unset', async () => {
    const fetchMock = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);
    const res = await aiEgressFetch('https://api.openai.com/v1/images/generations', { method: 'POST' }, undefined);
    expect(await res.text()).toBe('ok');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('fails instead of connecting directly when the proxy is down', async () => {
    const fetchMock = vi.fn(async () => new Response('direct'));
    vi.stubGlobal('fetch', fetchMock);
    server = http.createServer();
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;

    await expect(
      aiEgressFetch('https://api.openai.com/v1/images/generations', { method: 'POST' }, `http://127.0.0.1:${port}`),
    ).rejects.toThrow(/ECONNREFUSED/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a 101 answer with a clear error instead of throwing while building the response', async () => {
    vi.spyOn(https, 'request').mockImplementation(((
      _url: URL,
      _options: https.RequestOptions,
      callback: (res: http.IncomingMessage) => void,
    ) => {
      const req = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
      queueMicrotask(() => {
        const res = Object.assign(new EventEmitter(), { statusCode: 101, headers: { upgrade: 'websocket' } });
        callback(res as unknown as http.IncomingMessage);
        res.emit('end');
      });
      return req as unknown as http.ClientRequest;
    }) as unknown as typeof https.request);
    try {
      await expect(
        aiEgressFetch('https://api.openai.com/v1/images/generations', { method: 'POST' }, 'http://127.0.0.1:3128'),
      ).rejects.toThrow('api.openai.com answered with unsupported HTTP status 101');
    } finally {
      vi.restoreAllMocks();
    }
  });
});
