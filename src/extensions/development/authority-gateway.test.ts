import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createAuthorityGateway,
  spawnRpc,
  type GatewayLogEntry,
  type GatewayOptions,
  type RpcRun,
} from './authority-gateway.js';
import { handleWorkStoreRpc, WorkStore } from './store.js';

const TOKEN = `nwa_${'a'.repeat(43)}`;
const QUERY = JSON.stringify({ operation: 'query', method: 'list', args: [] });
const OK_ENVELOPE = JSON.stringify({ ok: true, result: { operation: 'query', result: [] } });

describe('work authority HTTPS gateway', () => {
  const servers: http.Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  });

  async function start(overrides: Partial<GatewayOptions> = {}) {
    const logs: GatewayLogEntry[] = [];
    const bodies: string[] = [];
    const server = http.createServer(
      createAuthorityGateway({
        verifyToken: (token) => (token === TOKEN ? { id: 'tok1' } : null),
        runRpc: async (body) => {
          bodies.push(body.toString('utf8'));
          return { kind: 'exit', code: 0, stdout: OK_ENVELOPE };
        },
        log: (entry) => logs.push(entry),
        ...overrides,
      }),
    );
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (
      body: string,
      headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` },
      pathname = '/work-rpc',
    ) => fetch(`${url}${pathname}`, { method: 'POST', headers, body });
    return { logs, bodies, post, url };
  }

  it('hands an authenticated query to the RPC unchanged and returns its envelope', async () => {
    const { post, bodies, logs } = await start();
    const response = await post(QUERY, { authorization: `Bearer ${TOKEN}`, 'cf-connecting-ip': '203.0.113.9' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(OK_ENVELOPE);
    expect(bodies).toEqual([QUERY]);
    expect(logs).toEqual([
      expect.objectContaining({
        ip: '203.0.113.9',
        token: 'tok1',
        operation: 'query',
        method: 'list',
        status: 200,
        outcome: 'ok',
      }),
    ]);
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
  });

  it('carries an owner-instructed design through to the work store', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-design-'));
    const file = path.join(directory, 'items.sqlite');
    try {
      const seed = new WorkStore(file);
      const item = seed.create({
        title: 'fix',
        kind: 'bug',
        module: 'workflow',
        purpose: 'fix',
        impact: 'broken',
        description: 'fix it',
        acceptance: ['works'],
      });
      seed.close();
      const runRpc = async (body: Buffer): Promise<RpcRun> => {
        let envelope: unknown;
        try {
          envelope = { ok: true, result: handleWorkStoreRpc(file, JSON.parse(body.toString('utf8'))) };
        } catch (error) {
          envelope = { ok: false, error: (error as Error).message, outcome: 'rejected' };
        }
        return { kind: 'exit', code: 0, stdout: JSON.stringify(envelope) };
      };
      const { post } = await start({ runRpc });
      const design = { size: 'small', brief: 'Fix it.', scope: ['src/'], plan: 'fix', topic: 'gw' };
      const invoke = (args: unknown[]) =>
        post(JSON.stringify({ operation: 'invoke', method: 'design', args, readonly: false }));

      const assigned = await (await invoke([item.id, design, 'owner assigned', 'ship it'])).json();
      expect(assigned).toMatchObject({ ok: true, result: { result: { status: 'ready', authorizedBy: 'ship it' } } });
      const self = await (await invoke([item.id, design, 'agent found more'])).json();
      expect(self).toMatchObject({
        ok: true,
        result: { result: { status: 'designed', authorizedBy: null, approval: { status: 'pending' } } },
      });
      const blank = (await (await invoke([item.id, design, 'bad', ' '])).json()) as { error: string };
      expect(blank).toMatchObject({ ok: false, outcome: 'rejected' });
      expect(blank.error).toContain('owner instruction');
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('returns an RPC error envelope as-is and records its outcome', async () => {
    const rejected = JSON.stringify({ ok: false, error: 'Unknown work item: X', outcome: 'rejected' });
    const { post, logs } = await start({ runRpc: async () => ({ kind: 'exit', code: 2, stdout: rejected }) });
    const response = await post(QUERY);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(rejected);
    expect(logs[0].outcome).toBe('rejected');
  });

  it('rejects missing and wrong tokens before running anything', async () => {
    const { post, bodies } = await start();
    expect((await post(QUERY, {})).status).toBe(401);
    expect((await post(QUERY, { authorization: 'Bearer nwa_wrong' })).status).toBe(401);
    expect((await post(QUERY, { authorization: TOKEN })).status).toBe(401);
    expect(bodies).toEqual([]);
  });

  it('blocks a source after repeated failures while other sources still pass', async () => {
    let clock = 1_000_000;
    const { post } = await start({ failureLimit: 3, blockMs: 60_000, now: () => clock });
    const from = (ip: string, token = 'nwa_wrong') => ({ authorization: `Bearer ${token}`, 'cf-connecting-ip': ip });
    for (let i = 0; i < 3; i++) expect((await post(QUERY, from('198.51.100.1'))).status).toBe(401);
    expect((await post(QUERY, from('198.51.100.1', TOKEN))).status).toBe(429);
    expect((await post(QUERY, from('198.51.100.2', TOKEN))).status).toBe(200);
    clock += 60_001;
    expect((await post(QUERY, from('198.51.100.1', TOKEN))).status).toBe(200);
  });

  it('refuses merges, unknown operations, bad JSON, oversized bodies, other paths and methods', async () => {
    const { post, bodies, url } = await start({ maxBodyBytes: 1024 });
    expect((await post(JSON.stringify({ operation: 'merge', snapshot: {}, bindingId: 'x' }))).status).toBe(400);
    expect((await post(JSON.stringify({ operation: 'drop' }))).status).toBe(400);
    expect((await post('{not json')).status).toBe(400);
    expect((await post(JSON.stringify({ operation: 'query', method: 'list', args: ['x'.repeat(2048)] }))).status).toBe(
      413,
    );
    expect((await post(QUERY, { authorization: `Bearer ${TOKEN}` }, '/other')).status).toBe(404);
    expect((await fetch(`${url}/work-rpc`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(405);
    expect(bodies).toEqual([]);
  });

  it('reports a timed-out or unreadable RPC as an unknown outcome', async () => {
    const runs: RpcRun[] = [{ kind: 'timeout' }, { kind: 'exit', code: 1, stdout: 'crash' }, { kind: 'oversize' }];
    const { post, logs } = await start({ runRpc: async () => runs.shift()! });
    expect((await post(QUERY)).status).toBe(504);
    expect((await post(QUERY)).status).toBe(500);
    expect((await post(QUERY)).status).toBe(500);
    expect(logs.map((entry) => entry.outcome)).toEqual(['unknown', 'unknown', 'unknown']);
  });

  it('queues beyond the concurrency limit and answers 503 once the queue is full', async () => {
    const release: Array<() => void> = [];
    let started = 0;
    const { post } = await start({
      concurrency: 1,
      queueLimit: 1,
      runRpc: () =>
        new Promise((resolve) => {
          started += 1;
          release.push(() => resolve({ kind: 'exit', code: 0, stdout: OK_ENVELOPE }));
        }),
    });
    const first = post(QUERY);
    await expect.poll(() => started).toBe(1);
    const second = post(QUERY);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const third = await post(QUERY);
    expect(third.status).toBe(503);
    release.shift()!();
    expect((await first).status).toBe(200);
    await expect.poll(() => started).toBe(2);
    release.shift()!();
    expect((await second).status).toBe(200);
  });
});

describe('spawnRpc', () => {
  it('passes the body on stdin and kills a process that outlives the timeout', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'spawn-rpc-'));
    try {
      const fake = path.join(directory, 'fake-node.sh');
      fs.writeFileSync(fake, '#!/bin/sh\nif [ -f slow ]; then exec sleep 5; fi\ncat\n', { mode: 0o755 });
      const run = spawnRpc({ node: fake, codeRoot: directory, timeoutMs: 5_000 });
      expect(await run(Buffer.from('{"ok":true}'))).toEqual({ kind: 'exit', code: 0, stdout: '{"ok":true}' });
      fs.writeFileSync(path.join(directory, 'slow'), '');
      const started = Date.now();
      expect(await spawnRpc({ node: fake, codeRoot: directory, timeoutMs: 300 })(Buffer.from('x'))).toEqual({
        kind: 'timeout',
      });
      expect(Date.now() - started).toBeLessThan(3_000);
      fs.rmSync(path.join(directory, 'slow'));
      expect(await spawnRpc({ node: fake, codeRoot: directory, maxResponseBytes: 2 })(Buffer.from('xyz'))).toEqual({
        kind: 'oversize',
      });
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
