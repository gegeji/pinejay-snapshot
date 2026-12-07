import http from 'node:http';
import { once } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const capabilityState = vi.hoisted(() => ({ unavailable: new Set<string>() }));
vi.mock('../../shared/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/config.js')>()),
  UNAVAILABLE_CAPABILITIES: capabilityState.unavailable,
}));

import { capabilityUnavailableMessage } from '../../shared/contracts/shared/capabilities.js';
import { closeDb } from '../../shared/db/connection.js';
import { getRuntimeEvents } from '../../shared/db/runtime-events.js';
import { getAuditEvents } from '../../shared/db/audit-events.js';
import { createGrant, getGrant, markGrantApproved } from './browser-gateway-grants.js';
import {
  createBrowserGatewayHttpHandler,
  fixedBearerResolverForTest,
  type BrowserGatewayHttpDeps,
} from './http-server.js';
import type { BrowserGatewayExecutorResult } from './types.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

type ExecuteFn = NonNullable<BrowserGatewayHttpDeps['execute']>;
type RequestApprovalFn = NonNullable<BrowserGatewayHttpDeps['requestApproval']>;

let server: http.Server;
let baseUrl: string;
let executeMock: ReturnType<typeof vi.fn>;
let approvalMock: ReturnType<typeof vi.fn>;

function defaultSuccess(): BrowserGatewayExecutorResult {
  return {
    ok: true,
    source: 'opencli',
    stdout: JSON.stringify([{ title: 'Paper', url: 'https://example.com/paper' }]),
    stderr: '',
    durationMs: 5,
  };
}

async function startServer(): Promise<void> {
  server = http.createServer(
    createBrowserGatewayHttpHandler({
      execute: executeMock as unknown as ExecuteFn,
      requestApproval: approvalMock as unknown as RequestApprovalFn,
      resolveBearerIdentity: fixedBearerResolverForTest({ agentGroupId: 'qa_agent', sessionId: 's1' }),
    }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind');
  baseUrl = `http://127.0.0.1:${address.port}`;
}

async function stopServer(): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

beforeEach(async () => {
  initMigratedTestDb();
  executeMock = vi.fn(async () => defaultSuccess());
  approvalMock = vi.fn(async () => undefined);
  await startServer();
});

afterEach(async () => {
  await stopServer();
  closeDb();
});

async function post(body: unknown): Promise<Response> {
  return fetch(`${baseUrl}/browser-gateway/run`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer test-bearer',
    },
    body: JSON.stringify(body),
  });
}

async function postWithBearer(body: unknown, bearer: string | null): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (bearer !== null) headers.authorization = `Bearer ${bearer}`;
  return fetch(`${baseUrl}/browser-gateway/run`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

async function startServerWithBearer(
  resolveBearerIdentity: NonNullable<BrowserGatewayHttpDeps['resolveBearerIdentity']>,
): Promise<void> {
  await stopServer();
  server = http.createServer(
    createBrowserGatewayHttpHandler({
      execute: executeMock as unknown as ExecuteFn,
      requestApproval: approvalMock as unknown as RequestApprovalFn,
      resolveBearerIdentity,
    }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind');
  baseUrl = `http://127.0.0.1:${address.port}`;
}

describe('browser gateway HTTP handler — happy path', () => {
  it('executes allowed read commands and writes the audit row', async () => {
    const res = await post({
      site: 'google-scholar',
      command: 'search',
      args: { query: 'agents' },
      agent_group_id: 'qa_agent',
      session_id: 's1',
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      source: 'opencli',
      site: 'google-scholar',
      command: 'search',
      used_login_state: true,
      foreground_used: false,
      items: [{ title: 'Paper', url: 'https://example.com/paper' }],
    });

    const events = getAuditEvents({ limit: 10 });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'browser_gateway_command',
      agent_group_id: 'qa_agent',
      status: 'succeeded',
    });
    const metadata = JSON.parse(events[0].metadata_json) as Record<string, unknown>;
    expect(metadata).toMatchObject({
      source: 'opencli',
      used_login_state: true,
      foreground_requested: false,
      foreground_allowed: false,
    });
  });
});

describe('browser gateway HTTP handler — denials', () => {
  it('returns WRITE_ACTION_BLOCKED for known write commands without invoking the executor', async () => {
    const res = await post({
      site: 'twitter',
      command: 'post',
      args: { text: 'nope' },
      agent_group_id: 'qa_agent',
      session_id: 's1',
    });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({ ok: false, error: { code: 'WRITE_ACTION_BLOCKED' } });
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('returns COMMAND_NOT_ALLOWED for unknown commands without invoking the executor', async () => {
    const res = await post({
      site: 'twitter',
      command: 'unknown-thing',
      agent_group_id: 'qa_agent',
      session_id: 's1',
    });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({ ok: false, error: { code: 'COMMAND_NOT_ALLOWED' } });
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('requires explicit http(s) url for Level-2 browser-read commands', async () => {
    const res = await post({
      site: 'browser',
      command: 'get-title',
      args: {},
      agent_group_id: 'qa_agent',
      session_id: 's1',
    });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({ ok: false, error: { code: 'COMMAND_NOT_ALLOWED' } });
    expect(executeMock).not.toHaveBeenCalled();
  });
});

describe('browser gateway HTTP handler — deployment capabilities', () => {
  afterEach(() => capabilityState.unavailable.clear());

  it('refuses every request with CAPABILITY_UNAVAILABLE (501) when browser is unavailable', async () => {
    capabilityState.unavailable.add('browser');

    const res = await post({ site: 'google-scholar', command: 'search', args: { query: 'x' } });

    expect(res.status).toBe(501);
    await expect(res.json()).resolves.toEqual({
      ok: false,
      error: { code: 'CAPABILITY_UNAVAILABLE', message: capabilityUnavailableMessage('browser'), retryable: false },
    });
    expect(executeMock).not.toHaveBeenCalled();
    const events = getRuntimeEvents({ kinds: ['capability.unavailable-invoked'] });
    expect(events).toHaveLength(1);
    expect(events[0]!.agent_group_id).toBe('qa_agent');
    expect(JSON.parse(events[0]!.detail_json)).toMatchObject({
      capability: 'browser',
      entryPoint: 'browser-gateway.run',
      operation: 'google-scholar/search',
    });
  });

  it('refuses only the twitter site when x_scrape is unavailable', async () => {
    capabilityState.unavailable.add('x_scrape');

    const twitter = await post({ site: 'twitter', command: 'timeline' });
    expect(twitter.status).toBe(501);
    await expect(twitter.json()).resolves.toMatchObject({
      error: { code: 'CAPABILITY_UNAVAILABLE', message: capabilityUnavailableMessage('x_scrape') },
    });
    expect(executeMock).not.toHaveBeenCalled();

    const scholar = await post({ site: 'google-scholar', command: 'search', args: { query: 'x' } });
    expect(scholar.status).toBe(200);
    expect(executeMock).toHaveBeenCalledOnce();
  });
});

describe('browser gateway HTTP handler — classified CLI failures', () => {
  it('maps executor CLI_NOT_INSTALLED to HTTP 500 with the same code', async () => {
    executeMock.mockImplementationOnce(async () => ({
      ok: false,
      source: 'autocli',
      error: { code: 'CLI_NOT_INSTALLED', message: 'missing', retryable: false },
      stderr: '',
      durationMs: 1,
    }));

    const res = await post({ site: 'twitter', command: 'timeline', agent_group_id: 'qa_agent', session_id: 's1' });
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toMatchObject({ ok: false, error: { code: 'CLI_NOT_INSTALLED' } });
  });

  it('maps executor AUTH_REQUIRED to HTTP 401', async () => {
    executeMock.mockImplementationOnce(async () => ({
      ok: false,
      source: 'autocli',
      error: { code: 'AUTH_REQUIRED', message: 'login required', retryable: true },
      stderr: '',
      durationMs: 1,
    }));

    const res = await post({ site: 'twitter', command: 'timeline', agent_group_id: 'qa_agent', session_id: 's1' });
    expect(res.status).toBe(401);
  });
});

describe('browser gateway HTTP handler — foreground approval', () => {
  it('returns NEEDS_FOREGROUND_APPROVAL, persists a pending grant, and (without a session) does not call requestApproval', async () => {
    executeMock.mockImplementationOnce(async () => ({
      ok: false,
      source: 'autocli',
      error: { code: 'NEEDS_FOREGROUND_APPROVAL', message: 'captcha', retryable: true },
      stderr: '',
      durationMs: 1,
    }));

    const res = await post({
      site: 'twitter',
      command: 'timeline',
      agent_group_id: 'qa_agent',
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string; approval_token?: string } };
    expect(body.error.code).toBe('NEEDS_FOREGROUND_APPROVAL');
    expect(body.error.approval_token).toMatch(/^bggrnt-/);
    expect(getGrant(body.error.approval_token!)?.status).toBe('pending');
    expect(approvalMock).not.toHaveBeenCalled();
  });

  it('runs with foreground=true when a valid grant token is presented, then consumes it', async () => {
    const grant = createGrant({
      agent_group_id: 'qa_agent',
      session_id: 's1',
      site: 'twitter',
      command: 'timeline',
      args_json: JSON.stringify({}),
      ttl_ms: 60_000,
    });
    markGrantApproved(grant.token);

    executeMock.mockImplementationOnce(async (input: { foreground: boolean }) => {
      expect(input.foreground).toBe(true);
      return {
        ok: true,
        source: 'autocli',
        stdout: JSON.stringify([]),
        stderr: '',
        durationMs: 1,
      };
    });

    const res = await post({
      site: 'twitter',
      command: 'timeline',
      foreground_token: grant.token,
      agent_group_id: 'qa_agent',
      session_id: 's1',
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ ok: true, foreground_used: true });
    expect(getGrant(grant.token)?.status).toBe('consumed');
  });

  it('rejects a foreground_token that targets a different site/command', async () => {
    const grant = createGrant({
      agent_group_id: 'qa_agent',
      session_id: 's1',
      site: 'twitter',
      command: 'timeline',
      args_json: JSON.stringify({}),
      ttl_ms: 60_000,
    });
    markGrantApproved(grant.token);

    const res = await post({
      site: 'twitter',
      command: 'bookmarks',
      foreground_token: grant.token,
      agent_group_id: 'qa_agent',
      session_id: 's1',
    });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({ ok: false, error: { code: 'COMMAND_NOT_ALLOWED' } });
  });

  it('rejects an unapproved (still pending) grant token', async () => {
    const grant = createGrant({
      agent_group_id: 'qa_agent',
      session_id: 's1',
      site: 'twitter',
      command: 'timeline',
      args_json: JSON.stringify({}),
      ttl_ms: 60_000,
    });

    const res = await post({
      site: 'twitter',
      command: 'timeline',
      foreground_token: grant.token,
      agent_group_id: 'qa_agent',
      session_id: 's1',
    });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({ ok: false, error: { code: 'COMMAND_NOT_ALLOWED' } });
  });
});

describe('browser gateway HTTP handler — bearer identity (H-6)', () => {
  it('returns 401 when Authorization header is missing', async () => {
    await startServerWithBearer(() => ({ agentGroupId: 'agent-a', sessionId: 'sess-a' }));

    const res = await postWithBearer(
      {
        site: 'google-scholar',
        command: 'search',
        args: { query: 'agents' },
      },
      null,
    );
    expect(res.status).toBe(401);
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('returns 401 when the bearer is unknown', async () => {
    await startServerWithBearer((bearer) =>
      bearer === 'valid-bearer' ? { agentGroupId: 'agent-a', sessionId: 'sess-a' } : null,
    );

    const res = await postWithBearer(
      { site: 'google-scholar', command: 'search', args: { query: 'agents' } },
      'forged-bearer',
    );
    expect(res.status).toBe(401);
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('IGNORES body-supplied agent_group_id; audit row uses bearer-derived identity', async () => {
    await startServerWithBearer((bearer) =>
      bearer === 'agent-a-bearer' ? { agentGroupId: 'agent-a', sessionId: 'sess-a' } : null,
    );

    const res = await postWithBearer(
      {
        site: 'google-scholar',
        command: 'search',
        args: { query: 'agents' },
        agent_group_id: 'agent-b',
        session_id: 'sess-b',
      },
      'agent-a-bearer',
    );
    expect(res.status).toBe(200);

    const events = getAuditEvents({ limit: 10 });
    expect(events).toHaveLength(1);
    expect(events[0].agent_group_id).toBe('agent-a');
    expect(events[0].session_id).toBe('sess-a');
  });

  it('mints foreground grants in the bearer-identified agent group, not the body-supplied one', async () => {
    await startServerWithBearer((bearer) =>
      bearer === 'agent-a-bearer' ? { agentGroupId: 'agent-a', sessionId: 'sess-a' } : null,
    );

    executeMock.mockImplementationOnce(async () => ({
      ok: false,
      source: 'autocli',
      error: { code: 'NEEDS_FOREGROUND_APPROVAL', message: 'captcha', retryable: true },
      stderr: '',
      durationMs: 1,
    }));

    const res = await postWithBearer(
      {
        site: 'twitter',
        command: 'timeline',
        agent_group_id: 'agent-b',
        session_id: 'sess-b',
      },
      'agent-a-bearer',
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { approval_token?: string } };
    expect(body.error.approval_token).toMatch(/^bggrnt-/);
    const grant = getGrant(body.error.approval_token!);
    expect(grant?.agent_group_id).toBe('agent-a');
    expect(grant?.session_id).toBe('sess-a');
  });
});
