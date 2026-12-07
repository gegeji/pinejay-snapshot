import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it } from 'vitest';

import {
  runSidecarContainer,
  type SidecarProcess,
  type SidecarRuntime,
} from '../../core/container/sidecar-container.js';
import { AGENTLY_MAIL_RUN_PATH, createAgentlyMailHandler, runWithRefresh, type AgentlyRunner } from './service.js';
import { AGENTLY_CONTAINER_DIR, agentlySidecarSpec } from './sidecar.js';

const INSTALL_ID = '00000000-0000-4000-8000-000000000001';
const HOST_DIR = '/synthetic/data/agently-cli';
const identity = { agentGroupId: 'ag-mail', sessionId: 'sess-1' };

interface FakeStep {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
  readonly hang?: boolean;
}

function fakeRuntime(steps: (args: readonly string[]) => FakeStep = () => ({ stdout: '{"data":[]}' })) {
  const spawned: string[][] = [];
  const removed: string[] = [];
  let active = 0;
  let maxActive = 0;
  const runtime: SidecarRuntime = {
    bin: 'fake-runtime',
    image: 'agent-image:test',
    installId: () => INSTALL_ID,
    spawn: (_bin, args) => {
      spawned.push([...args]);
      active += 1;
      maxActive = Math.max(maxActive, active);
      const proc = new EventEmitter() as EventEmitter & SidecarProcess;
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      Object.assign(proc, {
        stdout,
        stderr,
        kill: () => {
          active -= 1;
          stdout.end();
          stderr.end();
          setImmediate(() => proc.emit('close', null));
        },
      });
      const step = steps(args.slice(args.indexOf('agent-image:test') + 1));
      if (!step.hang) {
        setTimeout(() => {
          active -= 1;
          stdout.once('end', () => proc.emit('close', step.code ?? 0));
          stderr.end(step.stderr ?? '');
          stdout.end(step.stdout ?? '');
        }, 15);
      }
      return proc;
    },
    remove: async (name) => {
      removed.push(name);
    },
  };
  return { runtime, spawned, removed, maxActive: () => maxActive };
}

function sidecarRunner(runtime: SidecarRuntime, timeoutMs = 5_000): AgentlyRunner {
  return (args) =>
    runSidecarContainer(agentlySidecarSpec(HOST_DIR, args), { timeoutMs, maxOutputBytes: 4096 }, runtime);
}

const servers: http.Server[] = [];

async function serve(run: AgentlyRunner, resolve = (bearer: string) => (bearer === 'good' ? identity : null)) {
  const server = http.createServer(createAgentlyMailHandler({ resolveBearerIdentity: resolve, run }));
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${AGENTLY_MAIL_RUN_PATH}`;
  return async (args: unknown, bearer = 'good') => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ args }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

describe('Agently mail service', () => {
  it.each([
    [['message', '+send', '--to', 'someone@example.com', '--subject', 'Hi', '--body', 'x']],
    [['message', '+reply', '--id', 'msg_1', '--body', 'x']],
    [['message', '+forward', '--id', 'msg_1', '--to', 'someone@example.com']],
    [['message', '+trash', '--id', 'msg_1']],
    [['message', '+delete', '--all']],
    [['attachment', '+upload', '--file', './report.pdf']],
    [['attachment', '+download', '--msg', 'msg_1', '--att', 'att_1']],
    [['auth', 'refresh']],
    [['+me', '--dry-run', 'true']],
    [['message', '+list', '--dry-run', 'true']],
    [['message', '+list', '--limit=5']],
    [['message', '+list', '--limit', '0']],
    [['message', '+list', '--limit', '51']],
    [['message', '+list', '--limit', '5', '--limit', '6']],
    [['message', '+read']],
    [['message', '+read', '--id', '../config.json']],
    [['message', '+read', '--id', '--dry-run']],
    [['message', '+search', '--q', '--dry-run']],
    [['message', '+search', '--q', 'x'.repeat(201)]],
    [['message', '+search', '--q', 'line\nbreak']],
    [['message', '+search', '--q', 'invoice', '--limit', '5']],
    ['message +list'],
    [[]],
  ])('refuses %j without starting a sidecar', async (args) => {
    const fake = fakeRuntime();
    const call = await serve(sidecarRunner(fake.runtime));

    const { status, body } = await call(args);

    expect(status).toBe(400);
    expect(body.ok).toBe(false);
    expect(fake.spawned).toEqual([]);
  });

  it('refuses a caller without a valid bearer without starting a sidecar', async () => {
    const fake = fakeRuntime();
    const call = await serve(sidecarRunner(fake.runtime));

    expect((await call(['message', '+list'], 'other')).status).toBe(401);
    expect(fake.spawned).toEqual([]);
  });

  it('runs one sidecar at a time when requests arrive together', async () => {
    const fake = fakeRuntime();
    const call = await serve(sidecarRunner(fake.runtime));

    const results = await Promise.all([
      call(['message', '+list', '--limit', '5']),
      call(['message', '+search', '--q', 'invoice from -2025']),
      call(['+me']),
    ]);

    expect(results.map((result) => result.status)).toEqual([200, 200, 200]);
    expect(results[0].body).toEqual({ ok: true, result: { data: [] } });
    expect(fake.spawned).toHaveLength(3);
    expect(fake.maxActive()).toBe(1);
  });

  it('mounts only the Agently credential directory into the sidecar', async () => {
    const fake = fakeRuntime();
    const call = await serve(sidecarRunner(fake.runtime));

    await call(['message', '+read', '--id', 'msg_001']);

    const args = fake.spawned[0];
    const mounts = args.flatMap((arg, index) => (args[index - 1] === '--mount' ? [arg] : []));
    expect(mounts).toEqual([`type=bind,source=${HOST_DIR},target=${AGENTLY_CONTAINER_DIR}`]);
    expect(args.filter((arg) => arg === '-v' || arg === '--volume')).toEqual([]);
    expect(args).toContain(`AGENTLY_CLI_CONFIG_DIR=${AGENTLY_CONTAINER_DIR}`);
    expect(args).toContain(`nanoclaw-install=${INSTALL_ID}`);
    expect(args.slice(args.indexOf('--entrypoint'))).toEqual([
      '--entrypoint',
      'agently-cli',
      'agent-image:test',
      'message',
      '+read',
      '--id',
      'msg_001',
    ]);
  });

  it('removes a sidecar that runs past its time limit', async () => {
    const fake = fakeRuntime(() => ({ hang: true }));
    const call = await serve(sidecarRunner(fake.runtime, 50));

    const { status } = await call(['+me']);

    expect(status).toBe(504);
    expect(fake.removed).toHaveLength(1);
    expect(fake.spawned[0]).toContain(fake.removed[0]);
  });

  it('returns plain output as text when it is not JSON', async () => {
    const fake = fakeRuntime(() => ({ stdout: 'mailbox: agent@example.com' }));
    const call = await serve(sidecarRunner(fake.runtime));

    expect((await call(['+me'])).body).toEqual({ ok: true, text: 'mailbox: agent@example.com', truncated: false });
  });

  it('does not try to refresh when the mailbox was never authorized, and reports the failure', async () => {
    const commands: string[][] = [];
    const fake = fakeRuntime((args) => {
      commands.push([...args]);
      return {
        code: 3,
        stdout: JSON.stringify({ ok: false, error: { type: 'auth', message: 'authorization required' } }, null, 2),
        stderr: 'tip: Authorization required; follow the agently mail skill OAuth login flow.\n',
      };
    });
    const call = await serve((args) => runWithRefresh(sidecarRunner(fake.runtime), args));

    const { status, body } = await call(['message', '+list', '--limit', '1']);

    expect(status).toBe(502);
    expect(body.ok).toBe(false);
    expect(body.error).toBe('agently-cli exited with 3');
    expect(String(body.stdout)).toContain('authorization required');
    expect(commands).toEqual([['message', '+list', '--limit', '1']]);
  });

  it('reports a failure the CLI states in its output even when it exits with 0', async () => {
    const fake = fakeRuntime(() => ({
      code: 0,
      stdout: JSON.stringify({ ok: false, error: { type: 'not_found', message: 'message not found' } }),
    }));
    const call = await serve(sidecarRunner(fake.runtime));

    const { status, body } = await call(['message', '+read', '--id', 'msg_404']);

    expect(status).toBe(502);
    expect(body).toMatchObject({ ok: false, error: 'agently-cli reported a failure' });
    expect(String(body.stdout)).toContain('message not found');
  });

  it('refreshes the token once after an expired-token failure and retries', async () => {
    const calls: string[] = [];
    let expired = true;
    const run: AgentlyRunner = async (args) => {
      calls.push(args.join(' '));
      if (args[0] === 'auth') {
        expired = false;
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false, truncated: false };
      }
      return expired
        ? { exitCode: 1, stdout: '', stderr: 'access token expired', timedOut: false, truncated: false }
        : { exitCode: 0, stdout: '{}', stderr: '', timedOut: false, truncated: false };
    };

    const result = await runWithRefresh(run, ['message', '+list']);

    expect(result.exitCode).toBe(0);
    expect(calls).toEqual(['message +list', 'auth refresh', 'message +list']);
  });
});
