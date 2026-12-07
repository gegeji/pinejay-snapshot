import crypto from 'node:crypto';
import http from 'node:http';

import Database from 'better-sqlite3';
import fs from 'fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(true),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual<typeof import('../../shared/config.js')>('../../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-webhook-channel' };
});

const TEST_DIR = '/tmp/nanoclaw-test-webhook-channel';
const TEST_WEBHOOK_PORT = 38175;

import { closeDb, createAgentGroup, createMessagingGroup, createMessagingGroupAgent } from '../../shared/db/index.js';
import { inboundDbPath } from '../session/session-manager.js';
import { createWebhookAdapter, handleWebhookRequest } from './webhook.js';
import type { WebhookRoute } from '../../shared/channels/webhook-routes.js';
import * as webhookRoutesModule from '../../shared/channels/webhook-routes.js';
import { wakeContainer } from '../container/container-runner.js';
import { stopWebhookServer } from '../../shared/host-ops/webhook-server.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

function now(): string {
  return new Date().toISOString();
}

function sign(secret: string, body: string): string {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}

function makeRequest(body: string, secret: string, headers: Record<string, string> = {}): Request {
  return new Request('http://127.0.0.1/webhook/test-route', {
    method: 'POST',
    headers: { 'x-hub-signature-256': sign(secret, body), ...headers },
    body,
  });
}

beforeEach(() => {
  process.env.WEBHOOK_PORT = String(TEST_WEBHOOK_PORT);
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initMigratedTestDb();
  vi.mocked(wakeContainer).mockClear();
});

afterEach(async () => {
  await stopWebhookServer();
  delete process.env.WEBHOOK_PORT;
  closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  vi.restoreAllMocks();
});

describe('createWebhookAdapter — factory', () => {
  it('returns null when no routes config is present (mirrors missing-credentials convention)', () => {
    vi.spyOn(webhookRoutesModule, 'loadWebhookRoutes').mockReturnValue(null);
    expect(createWebhookAdapter()).toBeNull();
  });

  it('returns null when the config loads to zero valid routes', () => {
    vi.spyOn(webhookRoutesModule, 'loadWebhookRoutes').mockReturnValue(new Map());
    expect(createWebhookAdapter()).toBeNull();
  });

  it('creates an adapter that becomes connected only after setup registers its routes', async () => {
    vi.spyOn(webhookRoutesModule, 'loadWebhookRoutes').mockReturnValue(
      new Map([
        ['r1', { secret: 'x'.repeat(20), target: { channelType: 'telegram', platformId: '-1' } } as WebhookRoute],
      ]),
    );
    const adapter = createWebhookAdapter();
    expect(adapter).not.toBeNull();
    expect(adapter?.channelType).toBe('webhook');
    expect(adapter?.isConnected()).toBe(false);
    await adapter!.setup({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    });
    expect(adapter?.isConnected()).toBe(true);
    await adapter?.stopAccepting?.();
    expect(adapter?.isConnected()).toBe(false);
  });

  it('rejects setup and stays disconnected when the shared listener cannot bind', async () => {
    const blocker = http.createServer((_req, res) => res.end('occupied'));
    await new Promise<void>((resolve) => blocker.listen(TEST_WEBHOOK_PORT, '0.0.0.0', resolve));
    vi.spyOn(webhookRoutesModule, 'loadWebhookRoutes').mockReturnValue(
      new Map([
        ['r1', { secret: 'x'.repeat(20), target: { channelType: 'telegram', platformId: '-1' } } as WebhookRoute],
      ]),
    );
    const adapter = createWebhookAdapter();

    try {
      await expect(
        adapter!.setup({
          onInbound: () => {},
          onInboundEvent: () => {},
          onMetadata: () => {},
          onAction: () => 'acknowledge',
        }),
      ).rejects.toMatchObject({ code: 'EADDRINUSE' });
      expect(adapter?.isConnected()).toBe(false);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it('deliver() always throws — this channel is inbound-only', async () => {
    vi.spyOn(webhookRoutesModule, 'loadWebhookRoutes').mockReturnValue(
      new Map([
        ['r1', { secret: 'x'.repeat(20), target: { channelType: 'telegram', platformId: '-1' } } as WebhookRoute],
      ]),
    );
    const adapter = createWebhookAdapter();
    await expect(adapter!.deliver('p', null, { kind: 'chat', content: {} })).rejects.toThrow(/inbound-only/);
  });
});

describe('handleWebhookRequest', () => {
  const secret = 'a-real-secret-value-1234567890';

  function seedTarget(): void {
    createAgentGroup({ id: 'ag-1', name: 'Agent', folder: 'agent-1', created_at: now() });
    createMessagingGroup({
      id: 'mg-1',
      channel_type: 'telegram',
      platform_id: 'telegram:123',
      name: 'Chat',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    createMessagingGroupAgent({
      id: 'mga-1',
      messaging_group_id: 'mg-1',
      agent_group_id: 'ag-1',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 0,
      created_at: now(),
    });
  }

  const baseRoute: WebhookRoute = {
    secret,
    target: { channelType: 'telegram', platformId: 'telegram:123' },
  };

  it('rejects non-POST requests', async () => {
    const req = new Request('http://127.0.0.1/webhook/test-route', { method: 'GET' });
    const res = await handleWebhookRequest('test-route', baseRoute, req);
    expect(res.status).toBe(405);
  });

  it('rejects a disabled route', async () => {
    seedTarget();
    const body = JSON.stringify({ event: 'push' });
    const req = makeRequest(body, secret);
    const res = await handleWebhookRequest('test-route', { ...baseRoute, enabled: false }, req);
    expect(res.status).toBe(403);
  });

  it('waits for host readiness before dispatch and returns 503 when shutdown wins', async () => {
    seedTarget();
    const body = JSON.stringify({ event: 'push' });
    const req = makeRequest(body, secret);
    const waitForHostReady = vi.fn(async () => false);

    const res = await handleWebhookRequest('test-route', baseRoute, req, waitForHostReady);

    expect(waitForHostReady).toHaveBeenCalledOnce();
    expect(res.status).toBe(503);
    expect(wakeContainer).not.toHaveBeenCalled();
  });

  it('rejects a request with a bad signature and does not dispatch anything', async () => {
    seedTarget();
    const body = JSON.stringify({ event: 'push' });
    const req = new Request('http://127.0.0.1/webhook/test-route', {
      method: 'POST',
      headers: { 'x-hub-signature-256': 'sha256=0000' },
      body,
    });
    const res = await handleWebhookRequest('test-route', baseRoute, req);
    expect(res.status).toBe(401);
    expect(wakeContainer).not.toHaveBeenCalled();
  });

  it('rejects an unauthenticated request before it can occupy the startup wait', async () => {
    const waitForHostReady = vi.fn(async () => true);
    const req = new Request('http://127.0.0.1/webhook/test-route', {
      method: 'POST',
      headers: { 'x-hub-signature-256': 'sha256=0000' },
      body: JSON.stringify({ event: 'push' }),
    });

    const res = await handleWebhookRequest('test-route', baseRoute, req, waitForHostReady);

    expect(res.status).toBe(401);
    expect(waitForHostReady).not.toHaveBeenCalled();
  });

  it('rejects a request with no signature header at all', async () => {
    seedTarget();
    const body = JSON.stringify({ event: 'push' });
    const req = new Request('http://127.0.0.1/webhook/test-route', { method: 'POST', body });
    const res = await handleWebhookRequest('test-route', baseRoute, req);
    expect(res.status).toBe(401);
  });

  it('rejects invalid JSON body (after signature passes)', async () => {
    seedTarget();
    const body = 'not json';
    const req = makeRequest(body, secret);
    const res = await handleWebhookRequest('test-route', baseRoute, req);
    expect(res.status).toBe(400);
  });

  it('accepts and dispatches a valid signed request to the target session', async () => {
    seedTarget();
    const body = JSON.stringify({ event: 'push', ref: 'main' });
    const req = makeRequest(body, secret);
    const res = await handleWebhookRequest('test-route', baseRoute, req);
    expect(res.status).toBe(202);
    const json = (await res.json()) as { status: string; sessions: number };
    expect(json.status).toBe('accepted');
    expect(json.sessions).toBe(1);
    expect(wakeContainer).toHaveBeenCalledTimes(1);
  });

  it('writes a kind=webhook row with {source, event, payload} content into the target session inbound.db', async () => {
    seedTarget();
    const body = JSON.stringify({ event: 'push', ref: 'main' });
    const req = makeRequest(body, secret);
    await handleWebhookRequest('test-route', baseRoute, req);

    const { findSessionForAgent } = await import('../../shared/db/sessions.js');
    const session = findSessionForAgent('ag-1', 'mg-1', null);
    expect(session).toBeDefined();

    const inDb = new Database(inboundDbPath('ag-1', session!.id));
    const rows = inDb.prepare('SELECT kind, content FROM messages_in').all() as Array<{
      kind: string;
      content: string;
    }>;
    inDb.close();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe('webhook');
    const content = JSON.parse(rows[0]!.content) as { source: string; event: string; payload: unknown };
    expect(content.source).toBe('test-route');
    expect(content.event).toBe('push');
    expect(content.payload).toEqual({ event: 'push', ref: 'main' });
  });

  it('renders the payload through the route prompt template when configured', async () => {
    seedTarget();
    const body = JSON.stringify({ event: 'push', ref: 'main' });
    const req = makeRequest(body, secret);
    await handleWebhookRequest('test-route', { ...baseRoute, prompt: 'Push to {ref}' }, req);

    const { findSessionForAgent } = await import('../../shared/db/sessions.js');
    const session = findSessionForAgent('ag-1', 'mg-1', null);
    const inDb = new Database(inboundDbPath('ag-1', session!.id));
    const row = inDb.prepare('SELECT content FROM messages_in').get() as { content: string };
    inDb.close();
    const content = JSON.parse(row.content) as { payload: unknown };
    expect(content.payload).toBe('Push to main');
  });

  it('filters out a non-matching event without dispatching', async () => {
    seedTarget();
    const body = JSON.stringify({ event: 'delete' });
    const req = makeRequest(body, secret);
    const res = await handleWebhookRequest('test-route', { ...baseRoute, events: ['push'] }, req);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { status: string };
    expect(json.status).toBe('ignored');
    expect(wakeContainer).not.toHaveBeenCalled();
  });

  it('returns 502 when the target messaging group has no wired agents', async () => {
    const body = JSON.stringify({ event: 'push' });
    const req = makeRequest(body, secret);
    const res = await handleWebhookRequest('test-route', baseRoute, req);
    expect(res.status).toBe(502);
    expect(wakeContainer).not.toHaveBeenCalled();
  });

  it('rejects a payload over the body size cap via Content-Length', async () => {
    seedTarget();
    const body = JSON.stringify({ event: 'push', data: 'x'.repeat(2_000_000) });
    const req = makeRequest(body, secret);
    const res = await handleWebhookRequest('test-route', baseRoute, req);
    expect(res.status).toBe(413);
  });
});
