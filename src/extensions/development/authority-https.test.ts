import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  classifyHttpsAttempt,
  parseHelperOutput,
  postWorkRpc,
  postWorkRpcAsync,
  ACCESS_TOKEN_ENV,
  ACCESS_TOKEN_FILE,
  hostAccessToken,
  readAccessToken,
  type HttpsAttempt,
} from './authority-https.js';
import { storageCredentialPath } from '../../shared/storage/roots-config.js';
import { cliAccessToken } from '../../shared/workflow/work-authority-token.js';
import {
  authorityQueryTransport,
  authorityTransport,
  openWorkStore,
  type WorkAuthorityConfig,
  type WorkStoreRpcRequest,
  type WorkStoreRpcResponse,
} from './store.js';

const config: WorkAuthorityConfig = {
  version: 1,
  sshTarget: 'oracle',
  codeRoot: '/data/nanoclaw/code',
  sudoUser: 'nanoclaw',
  node: '/usr/local/bin/node',
  https: { url: 'https://nano.example.com/work-rpc' },
};
const TOKEN = `nwa_${'b'.repeat(43)}`;
const query: WorkStoreRpcRequest = { operation: 'query', method: 'list', args: [] };
const invoke: WorkStoreRpcRequest = { operation: 'invoke', method: 'create', args: [{}], readonly: false };
const viaHttps: WorkStoreRpcResponse = { operation: 'query', result: ['https'] };
const viaSsh: WorkStoreRpcResponse = { operation: 'query', result: ['ssh'] };
const envelope = (result: WorkStoreRpcResponse) => JSON.stringify({ ok: true, result });

function harness(attempt: HttpsAttempt, token: string | null = TOKEN, overrides: Partial<WorkAuthorityConfig> = {}) {
  const posts: Array<{ url: string; token: string; body: string }> = [];
  const sshCalls: WorkStoreRpcRequest[] = [];
  const warnings: string[] = [];
  const transport = authorityTransport(
    { ...config, ...overrides },
    {
      token,
      post: (url, sent, body) => {
        posts.push({ url, token: sent, body });
        return attempt;
      },
      ssh: (request) => {
        sshCalls.push(request);
        return viaSsh;
      },
      warn: (message) => warnings.push(message),
    },
  );
  return { transport, posts, sshCalls, warnings };
}

describe('HTTPS authority transport', () => {
  it('sends the request over HTTPS with the token and uses the envelope when it succeeds', () => {
    const h = harness({ kind: 'response', status: 200, body: envelope(viaHttps) });
    expect(h.transport(query)).toEqual(viaHttps);
    expect(h.posts).toEqual([{ url: config.https!.url, token: TOKEN, body: JSON.stringify(query) }]);
    expect(h.sshCalls).toEqual([]);
    expect(h.warnings).toEqual([]);
  });

  it('uses only SSH without a token or without an https URL', () => {
    for (const h of [
      harness({ kind: 'response', status: 200, body: envelope(viaHttps) }, null),
      harness({ kind: 'response', status: 200, body: envelope(viaHttps) }, TOKEN, { https: undefined }),
    ]) {
      expect(h.transport(query)).toEqual(viaSsh);
      expect(h.posts).toEqual([]);
      expect(h.warnings).toEqual([]);
    }
  });

  it('keeps the bind merge on SSH', () => {
    const h = harness({ kind: 'response', status: 200, body: envelope(viaHttps) });
    const merge = { operation: 'merge', snapshot: {}, bindingId: 'bind-x' } as unknown as WorkStoreRpcRequest;
    h.transport(merge);
    expect(h.posts).toEqual([]);
    expect(h.sshCalls).toEqual([merge]);
  });

  it('falls back to SSH with a warning for any failed query', () => {
    const attempts: HttpsAttempt[] = [
      { kind: 'error', code: 'ECONNREFUSED', message: 'refused', tlsEstablished: false },
      { kind: 'error', code: 'ECONNRESET', message: 'reset', tlsEstablished: true },
      { kind: 'error', code: 'TIMEOUT', message: 'timed out', tlsEstablished: true },
      { kind: 'response', status: 401, body: '{"ok":false,"error":"unauthenticated"}' },
      { kind: 'response', status: 524, body: 'timeout' },
      { kind: 'response', status: 200, body: '<html>' },
    ];
    for (const attempt of attempts) {
      const h = harness(attempt);
      expect(h.transport(query)).toEqual(viaSsh);
      expect(h.warnings).toHaveLength(1);
      expect(h.warnings[0]).toContain('using SSH');
    }
  });

  it('retries a mutation over SSH only when the request provably never ran', () => {
    const notDelivered: HttpsAttempt[] = [
      { kind: 'error', code: 'ENOTFOUND', message: 'dns', tlsEstablished: false },
      { kind: 'error', code: 'ECONNREFUSED', message: 'refused', tlsEstablished: false },
      { kind: 'error', code: 'CERT_HAS_EXPIRED', message: 'tls', tlsEstablished: false },
      { kind: 'error', code: 'ECONNRESET', message: 'read ECONNRESET', tlsEstablished: false },
      { kind: 'error', code: 'TIMEOUT', message: 'request timed out', tlsEstablished: false },
      ...[401, 429, 502, 503, 530].map((status) => ({ kind: 'response' as const, status, body: '' })),
    ];
    for (const attempt of notDelivered) {
      const h = harness(attempt);
      expect(h.transport(invoke)).toEqual(viaSsh);
      expect(h.sshCalls).toEqual([invoke]);
    }
  });

  it('reports a mutation whose request may have run as unknown instead of retrying it', () => {
    const maybeRan: HttpsAttempt[] = [
      { kind: 'error', code: 'TIMEOUT', message: 'timed out', tlsEstablished: true },
      { kind: 'error', code: 'ECONNRESET', message: 'read ECONNRESET', tlsEstablished: true },
      { kind: 'error', code: 'HELPER_FAILED', message: 'killed', tlsEstablished: true },
      ...[500, 504, 520, 524].map((status) => ({ kind: 'response' as const, status, body: '' })),
      { kind: 'response', status: 200, body: '<html>' },
    ];
    for (const attempt of maybeRan) {
      const h = harness(attempt);
      expect(() => h.transport(invoke)).toThrow();
      expect(h.sshCalls).toEqual([]);
    }
  });

  it('passes an authority rejection through without falling back', () => {
    const rejected = JSON.stringify({ ok: false, error: 'Unknown work item: X', outcome: 'rejected' });
    const h = harness({ kind: 'response', status: 200, body: rejected });
    expect(() => h.transport(query)).toThrow('Unknown work item: X');
    expect(() => h.transport(invoke)).toThrow('Unknown work item: X');
    expect(h.sshCalls).toEqual([]);
  });

  it('rejects a non-https authority URL', () => {
    for (const url of ['http://nano.example.com/work-rpc', 'https://u:p@nano.example.com/', 'not a url'])
      expect(() => authorityTransport({ ...config, https: { url } }, { token: TOKEN, ssh: () => viaSsh })).toThrow(
        'https.url',
      );
  });
});

describe('HTTPS attempt parsing', () => {
  it('reads the helper protocol', () => {
    expect(parseHelperOutput('R 200\n{"ok":true}')).toEqual({ kind: 'response', status: 200, body: '{"ok":true}' });
    expect(parseHelperOutput('E ECONNREFUSED before-tls\nconnect ECONNREFUSED')).toEqual({
      kind: 'error',
      code: 'ECONNREFUSED',
      message: 'connect ECONNREFUSED',
      tlsEstablished: false,
    });
    expect(parseHelperOutput('E ECONNRESET after-tls\nread ECONNRESET')).toMatchObject({ tlsEstablished: true });
    expect(parseHelperOutput('garbage')).toMatchObject({ kind: 'error', tlsEstablished: true });
  });

  it('classifies unknown statuses conservatively', () => {
    expect(
      classifyHttpsAttempt({ kind: 'error', code: 'ECONNRESET', message: 'x', tlsEstablished: false }),
    ).toMatchObject({ delivered: 'no' });
    expect(classifyHttpsAttempt({ kind: 'response', status: 418, body: '' })).toMatchObject({ delivered: 'maybe' });
    expect(classifyHttpsAttempt({ kind: 'response', status: 413, body: '' })).toMatchObject({ delivered: 'no' });
  });

  it('reports a refused connection from the real fetch helper as not delivered', async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    await new Promise((resolve) => server.close(resolve));
    const attempt = postWorkRpc(`https://127.0.0.1:${port}/work-rpc`, TOKEN, '{}');
    expect(attempt).toMatchObject({ kind: 'error', code: 'ECONNREFUSED', tlsEstablished: false });
    expect(classifyHttpsAttempt(attempt)).toMatchObject({ delivered: 'no' });
  });
});

describe('real TLS handshake reset', () => {
  it.each([
    ['reset', 'c.destroy()'],
    ['closed', 'setTimeout(()=>c.end(),100)'],
  ])('reports a connection %s during the handshake as not delivered', async (_label, close) => {
    const server = spawn(
      process.execPath,
      [
        '-e',
        `const s=require('net').createServer(c=>${close}).listen(0,'127.0.0.1',()=>console.log(s.address().port))`,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    try {
      const port = await new Promise<number>((resolve) =>
        server.stdout.once('data', (d) => resolve(Number(String(d)))),
      );
      const attempt = postWorkRpc(`https://127.0.0.1:${port}/work-rpc`, TOKEN, '{}');
      expect(attempt).toMatchObject({ kind: 'error', tlsEstablished: false });
      expect(classifyHttpsAttempt(attempt)).toMatchObject({ delivered: 'no' });
    } finally {
      server.kill();
    }
  });
});

describe('access token lookup', () => {
  it('uses the environment value without locating the token file', () => {
    const file = vi.fn(() => {
      throw new Error('local lookup forbidden');
    });
    expect(readAccessToken({ envValue: ' env-token ', file })).toBe('env-token');
    expect(file).not.toHaveBeenCalled();
  });
  it('prefers the environment, then the token file, else none', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'work-token-'));
    try {
      const file = path.join(directory, 'token');
      expect(readAccessToken({ envValue: undefined, file: () => file })).toBeNull();
      fs.writeFileSync(file, `${TOKEN}\n`);
      expect(readAccessToken({ envValue: undefined, file: () => file })).toBe(TOKEN);
      expect(readAccessToken({ envValue: '  ', file: () => file })).toBe(TOKEN);
      expect(readAccessToken({ envValue: ' env-token ', file: () => file })).toBe('env-token');
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
  it('reads the Host token from the process environment setting, then the install credential file', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'work-token-'));
    try {
      const file = path.join(directory, ACCESS_TOKEN_FILE);
      fs.writeFileSync(file, `${TOKEN}\n`);
      const reads: Array<{ key: string; source: string }> = [];
      const host = (envValue: string | undefined) => ({
        settings: {
          get(key: string, options: { source: 'process' }) {
            reads.push({ key, source: options.source });
            return envValue;
          },
        },
        install: { credentialPath: (name: string) => path.join(directory, name) },
      });
      expect(hostAccessToken(host(undefined))).toBe(TOKEN);
      expect(hostAccessToken(host('host-env-token'))).toBe('host-env-token');
      expect(reads).toEqual([
        { key: ACCESS_TOKEN_ENV, source: 'process' },
        { key: ACCESS_TOKEN_ENV, source: 'process' },
      ]);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
  it('reads the CLI token from its environment, then the credential directory under its home', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'work-token-home-'));
    try {
      expect(cliAccessToken({}, home)).toBeNull();
      const file = storageCredentialPath(ACCESS_TOKEN_FILE, home);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${TOKEN}\n`);
      expect(cliAccessToken({}, home)).toBe(TOKEN);
      expect(cliAccessToken({ [ACCESS_TOKEN_ENV]: ' cli-env-token ' }, home)).toBe('cli-env-token');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('the token is a required choice', () => {
  it('refuses a transport or store opened without saying whether there is a token', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'work-store-'));
    try {
      const omitted = {} as { token: string | null };
      expect(() => authorityTransport(config, { ...omitted, ssh: () => viaSsh })).toThrow(/needs an access token/);
      expect(() => authorityQueryTransport(config, omitted)).toThrow(/needs an access token/);
      expect(() => openWorkStore(root, {} as { accessToken: string | null })).toThrow(/needs an access token/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('sends requests over HTTPS with a token and over SSH with an explicit null', () => {
    const withToken = harness({ kind: 'response', status: 200, body: envelope(viaHttps) }, TOKEN);
    expect(withToken.transport(query)).toEqual(viaHttps);
    const withoutToken = harness({ kind: 'response', status: 200, body: envelope(viaHttps) }, null);
    expect(withoutToken.transport(query)).toEqual(viaSsh);
    expect(withoutToken.posts).toEqual([]);
  });
});

describe('asynchronous authority queries', () => {
  const queryRequest: WorkStoreRpcRequest & { operation: 'query' } = {
    operation: 'query',
    method: 'approvals',
    args: [],
  };

  function asyncHarness(attempt: HttpsAttempt, token: string | null = TOKEN) {
    const sshCalls: WorkStoreRpcRequest[] = [];
    const warnings: string[] = [];
    const transport = authorityQueryTransport(config, {
      token,
      post: async () => attempt,
      ssh: async (request) => {
        sshCalls.push(request);
        return viaSsh;
      },
      warn: (message) => warnings.push(message),
    });
    return { transport, sshCalls, warnings };
  }

  it('uses the HTTPS envelope and falls back to SSH for any failed query', async () => {
    const ok = asyncHarness({ kind: 'response', status: 200, body: envelope(viaHttps) });
    expect(await ok.transport(queryRequest)).toEqual(viaHttps);
    expect(ok.sshCalls).toEqual([]);
    for (const attempt of [
      { kind: 'error', code: 'ECONNRESET', message: 'reset', tlsEstablished: true },
      { kind: 'response', status: 524, body: 'timeout' },
      { kind: 'response', status: 200, body: '<html>' },
    ] as HttpsAttempt[]) {
      const h = asyncHarness(attempt);
      expect(await h.transport(queryRequest)).toEqual(viaSsh);
      expect(h.sshCalls).toEqual([queryRequest]);
      expect(h.warnings[0]).toContain('using SSH');
    }
    const sshOnly = asyncHarness({ kind: 'response', status: 200, body: envelope(viaHttps) }, null);
    expect(await sshOnly.transport(queryRequest)).toEqual(viaSsh);
  });

  it('passes an authority rejection through without falling back', async () => {
    const h = asyncHarness({
      kind: 'response',
      status: 200,
      body: JSON.stringify({ ok: false, error: 'Unknown work item: X', outcome: 'rejected' }),
    });
    await expect(h.transport(queryRequest)).rejects.toThrow('Unknown work item: X');
    expect(h.sshCalls).toEqual([]);
  });

  it('runs the real HTTPS helper without blocking the event loop', async () => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      setTimeout(() => socket.destroy(), 300);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    try {
      const attempt = await postWorkRpcAsync(`https://127.0.0.1:${port}/work-rpc`, TOKEN, '{}');
      expect(attempt).toMatchObject({ kind: 'error', tlsEstablished: false });
      expect(classifyHttpsAttempt(attempt)).toMatchObject({ delivered: 'no' });
      expect(sockets.size).toBe(1);
      expect(ticks).toBeGreaterThan(3);
    } finally {
      clearInterval(timer);
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('runs SSH queries without blocking the event loop and sends the request on stdin', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'authority-ssh-async-'));
    const requestLog = path.join(directory, 'request.json');
    fs.writeFileSync(
      path.join(directory, 'ssh'),
      ['#!/bin/sh', `cat > '${requestLog}'`, 'sleep 0.3', `printf '%s' '${envelope(viaSsh)}'`, ''].join('\n'),
      { mode: 0o700 },
    );
    const previousPath = process.env.PATH;
    process.env.PATH = `${directory}${path.delimiter}${previousPath ?? ''}`;
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    try {
      const transport = authorityQueryTransport({ ...config, https: undefined }, { token: null });
      expect(await transport(queryRequest)).toEqual(viaSsh);
      expect(JSON.parse(fs.readFileSync(requestLog, 'utf8'))).toEqual(queryRequest);
      expect(ticks).toBeGreaterThan(3);
    } finally {
      clearInterval(timer);
      process.env.PATH = previousPath;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
