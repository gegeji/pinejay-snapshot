import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const testState = vi.hoisted(() => ({ boardPort: 0, cacheRoot: '' }));

import { closeDb, getDb } from '../../shared/db/connection.js';
import { composeHostExtensions } from '../../core/extension-runtime/compose.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import type { HostExtensionCapabilities } from '../../shared/contracts/host-capabilities.js';
import { startRuntimeBoardServer, type RuntimeBoardServer } from '../../core/runtime-board/server.js';
import {
  hostReviewerBaseUrl,
  isAgentOnlyWidgetWrite,
  isWidgetBrowserCapabilityRead,
  widgetHostExtension,
} from './extension.js';
import { publishWidget } from './db.js';
import { widgetService } from './service.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const TOKEN = 'widget-loopback-token';
const BEARER = 'widget-bearer';
const OTHER_SESSION_BEARER = 'widget-bearer-other-session';
const HTML = '<div data-nanoclaw-contract="1" data-nanoclaw-kind="chart" data-nanoclaw-style="data-chart">ok</div>';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

function capabilities(markDirty: (view: string) => void): HostExtensionCapabilities {
  const unused = () => {
    throw new Error('not used in this test');
  };
  return {
    board: { markDirty },
    containers: { buildGroupImage: unused, restartGroup: unused, restartSession: unused },
    render: { rasterize: async (target) => Buffer.from(String(target)) },
    models: { structuredTurn: unused },
    agent: {
      runTask: unused,
      stopTask: () => undefined,
      cancelTask: unused,
      pauseTask: unused,
      resumeTask: unused,
      updateTask: unused,
      retireTaskSeries: unused,
      retireSeriesOutsideBackend: unused,
      reviseTask: unused,
      initGroupFolder: unused,
      notify: async (_group, _session, message) => ({ messageId: message.id, created: true }),
      wake: unused,
      settlePendingMessages: unused,
    },
    messages: {
      send: unused,
      receipt: unused,
      cancel: unused,
      queued: unused,
      userDmRoute: unused,
      editReplyMarkup: unused,
    },
    logicalChannels: { injectInbound: unused },
    sessions: {
      resolve: unused,
      refreshRouting: unused,
      replaceDestinations: unused,
      proposeSuggestedJob: unused,
      acceptSuggestedJob: unused,
      dismissSuggestedJob: unused,
      query: {
        listTasks: unused,
        firstLiveTaskInRuns: unused,
        latestSenderUserId: () => '',
        replyRoute: unused,
        inboundStatus: (_group, _session, ids) => ids.map((messageId) => ({ messageId, status: 'missing' as const })),
        peerOriginSession: unused,
        chatTurns: unused,
        processingTasks: unused,
        processingClaimIds: unused,
        replyCount: unused,
        replies: unused,
        proactiveSendsSince: unused,
        inboundTurn: unused,
        recentChatContents: unused,
        suggestedJob: unused,
      },
    },
    state: { dir: unused },
  };
}

let board: RuntimeBoardServer;
let stopWidget: () => Promise<void>;
let runtime: ReturnType<typeof composeHostExtensions>;
let bridge: http.RequestListener;
let dirty: string[];

async function setUp(): Promise<void> {
  initMigratedTestDb();
  testState.cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'widget-cache-'));
  testState.boardPort = await freePort();
  dirty = [];
  runtime = composeHostExtensions([widgetHostExtension], {
    recordEvent: () => 'event',
    capabilities: capabilities((view) => dirty.push(view)),
    settings: { get: (key) => ({ DASHBOARD_SECRET: 'test-secret' })[key], processEnv: () => ({}) },
    install: {
      ...hostInstall,
      runtimeBoard: { bindHost: '127.0.0.1', port: testState.boardPort, publicOrigin: '' },
      storageRoots: () => ({ ...hostInstall.storageRoots(), cacheRoot: testState.cacheRoot }),
    },
  });
  const [{ service: containerService }] = runtime.containerServices;
  bridge = containerService.createHandler({
    resolveBearerIdentity: (bearer) =>
      bearer === BEARER
        ? { agentGroupId: 'g', sessionId: 's' }
        : bearer === OTHER_SESSION_BEARER
          ? { agentGroupId: 'g', sessionId: 's-other' }
          : null,
  });
  const [{ service }] = runtime.services;
  const handle = await service.start({ rehearsal: false });
  stopWidget = async () => void (await service.stop?.(handle));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'widget-board-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<html><head></head><body /></html>');
  board = await startRuntimeBoardServer({
    host: '127.0.0.1',
    port: testState.boardPort,
    webDistDir: dir,
    loopbackToken: TOKEN,
    extensionRoutes: runtime.boardRoutes.map((entry) => entry.route),
  });
}

beforeEach(async () => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await setUp();
      return;
    } catch (error) {
      await stopWidget?.().catch(() => undefined);
      closeDb();
      if (attempt >= 2 || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    }
  }
});

afterEach(async () => {
  for (const { route } of runtime.boardRoutes) route.closeStreams?.();
  await board?.close();
  await stopWidget();
  closeDb();
});

async function bridgeRequest(
  method: string,
  url: string,
  options: { bearer?: string; body?: unknown } = {},
): Promise<{ status: number; body: string }> {
  const server = http.createServer(bridge);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: {
        ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}),
        'content-type': 'application/json',
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    return { status: response.status, body: await response.text() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('Widget extension', () => {
  it('registers one of each attachment point under the widget extension', () => {
    expect(runtime.services.map((entry) => entry.service.name)).toEqual(['Widget server']);
    expect(runtime.containerServices[0].service).toMatchObject({
      pathPrefix: '/widgets',
      urlEnv: 'NANOCLAW_HOST_WIDGET_URL',
      bearerEnv: 'NANOCLAW_WIDGET_WRITE_BEARER',
    });
    expect(runtime.channelOutboundKinds[0].kind).toMatchObject({
      kind: 'widget_attachment',
      skipChannelTypes: ['web'],
    });
    expect(runtime.sweepJobs.map((entry) => entry.job.name)).toEqual(['widget-storage-maintenance']);
    expect(runtime.containerConfigs).toEqual([]);
    expect(runtime.boardRoutes.map((entry) => entry.route.pathPrefix)).toEqual([
      '/widget/',
      '/api/widgets',
      '/api/map-sources/',
      '/assets/',
      '/api/runtime-board/widgets',
      '/widgets',
    ]);
    expect(Object.keys(runtime.boardWriteBackends)).toEqual(['deleteWidget']);
  });

  it('serves containers through the bridge with the core bearer and board browsers on the same origin', async () => {
    expect((await bridgeRequest('POST', '/widgets/api/widgets', { body: {} })).status).toBe(401);
    const created = await bridgeRequest('POST', '/widgets/api/widgets', {
      bearer: BEARER,
      body: { agentGroupId: 'g', title: 'Widget', html: HTML },
    });
    expect(created.status).toBe(201);
    const { id } = JSON.parse(created.body) as { id: string };
    expect(dirty).toEqual(['widgets']);

    const base = board.url;
    const denied = await fetch(`${base}/api/widgets`, {
      method: 'POST',
      headers: { 'x-nanoclaw-loopback-token': TOKEN },
      body: '{}',
    });
    expect(denied.status).toBe(401);
    const viewer = await fetch(`${base}/widget/${id}`, { headers: { 'x-nanoclaw-loopback-token': 'client-supplied' } });
    expect(viewer.status).toBe(200);
    const page = await viewer.text();
    expect(page).toContain(TOKEN);
    expect(page).not.toContain('client-supplied');
    expect((await fetch(`${base}/assets/morphdom/morphdom-umd.min.js`)).status).toBe(200);

    const draftPng = await fetch(`${base}/api/widgets/${id}.png`);
    expect(draftPng.status).toBe(409);
    publishWidget(getDb(), id);
    const finalPng = await fetch(`${base}/api/widgets/${id}.png`);
    expect(finalPng.status).toBe(200);
    expect(finalPng.headers.get('content-type')).toContain('image/png');
    expect(await finalPng.text()).toContain(`${base}/widget/${id}`);

    expect((await fetch(`${base}/api/widgets/${id}/state`)).status).toBe(403);
    expect(
      (await fetch(`${base}/api/widgets/${id}/state`, { headers: { 'x-nanoclaw-loopback-token': TOKEN } })).status,
    ).toBe(200);
    const controller = new AbortController();
    const stream = await fetch(`${base}/api/widgets/${id}/state-stream`, { signal: controller.signal });
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    controller.abort();

    const redirect = await fetch(`${base}/widgets`, { redirect: 'manual' });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('location')).toBe('/runtime/widgets');
  });

  it('hands widget pages no token when the local listener takes credentials only', async () => {
    const created = await bridgeRequest('POST', '/widgets/api/widgets', {
      bearer: BEARER,
      body: { agentGroupId: 'g', title: 'Widget', html: HTML },
    });
    const { id } = JSON.parse(created.body) as { id: string };
    publishWidget(getDb(), id);
    await board.close();
    const reader = `npa_${'r'.repeat(43)}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'widget-board-'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<html><head></head><body /></html>');
    board = await startRuntimeBoardServer({
      host: '127.0.0.1',
      port: testState.boardPort,
      webDistDir: dir,
      loopbackToken: TOKEN,
      localBrowserAuth: 'credentials',
      extensionRoutes: runtime.boardRoutes.map((entry) => entry.route),
      agentCredentials: {
        enabled: true,
        verify: (secret) =>
          secret === reader
            ? { kind: 'valid', identity: { id: 'r1', name: 'reader', scope: 'read', actorId: 'agent:reader' } }
            : { kind: 'unknown' },
        recordAudit: () => {},
      },
    });
    const base = board.url;

    for (const pathname of [
      `/widget/${id}`,
      `/api/widgets/${id}/state`,
      `/api/widgets/${id}/state-stream`,
      `/api/widgets/${id}.png`,
    ]) {
      const res = await fetch(base + pathname, { headers: { 'x-nanoclaw-loopback-token': TOKEN } });
      expect({ pathname, status: res.status }).toEqual({ pathname, status: 401 });
      expect(await res.text()).not.toContain(TOKEN);
    }

    expect((await fetch(`${base}/assets/morphdom/morphdom-umd.min.js`)).status).toBe(200);
    expect((await fetch(`${base}/assets/mathjax/tex-svg.js`)).status).toBe(200);
    expect((await fetch(`${base}/assets/mathjax/not-a-file.js`)).status).toBe(401);

    const viewer = await fetch(`${base}/widget/${id}`, {
      headers: { authorization: `Bearer ${reader}`, 'x-nanoclaw-loopback-token': 'client-supplied' },
    });
    expect(viewer.status).toBe(200);
    const page = await viewer.text();
    expect(page).not.toContain(TOKEN);
    expect(page).not.toContain('client-supplied');
    expect(page).not.toContain('<meta name="nanoclaw-loopback-token"');
    expect(page).toContain('x-nanoclaw-panel-request');
    const write = await fetch(`${base}/api/widgets/${id}/state`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${reader}`, 'content-type': 'application/json' },
      body: JSON.stringify({ state: {}, version: 0 }),
    });
    expect(write.status).toBe(403);

    const own = board.hostBrowserCookie!;
    const rendered = await fetch(`${base}/widget/${id}?mode=rasterize`, {
      headers: { cookie: `${own.name}=${own.value}` },
    });
    expect(rendered.status).toBe(200);
    expect(await rendered.text()).not.toContain(TOKEN);

    const attachment = await runtime.channelOutboundKinds[0].kind.render(
      { widget_id: id },
      { agentGroupId: 'g', sessionId: 's', messageId: 'm1' },
    );
    expect(Buffer.from(attachment.files[0].data).toString()).toContain(`/widget/${id}?mode=rasterize`);
  });

  it('answers a publish of a published widget with its publication, and tells only the publishing session to attach it', async () => {
    const created = await bridgeRequest('POST', '/widgets/api/widgets', {
      bearer: BEARER,
      body: { agentGroupId: 'g', sessionId: 's', title: 'Widget', html: HTML },
    });
    const { id } = JSON.parse(created.body) as { id: string };
    const publication = publishWidget(getDb(), id, { sessionId: 's' }).publication;

    const finalize = async (bearer: string) => {
      const response = await bridgeRequest('POST', `/widgets/api/widgets/${id}/finalize`, { bearer, body: {} });
      expect(response.status).toBe(200);
      return JSON.parse(response.body) as {
        didFinalize: boolean;
        attachmentOwner: boolean;
        publication: { id: string };
      };
    };
    const same = await finalize(BEARER);
    expect(same).toMatchObject({ didFinalize: false, attachmentOwner: true, publication: { id: publication.id } });
    const other = await finalize(OTHER_SESSION_BEARER);
    expect(other).toMatchObject({ didFinalize: false, attachmentOwner: false, publication: { id: publication.id } });
  });

  it('lists the gallery and soft-deletes through the service, signalling the board once', async () => {
    const created = await bridgeRequest('POST', '/widgets/api/widgets', {
      bearer: BEARER,
      body: { agentGroupId: 'g', title: 'Gallery item', html: HTML },
    });
    const { id } = JSON.parse(created.body) as { id: string };
    dirty = [];
    expect(widgetService.listGallery().widgets.map((widget) => widget.title)).toEqual(['Gallery item']);
    expect(widgetService.softDelete(id)).toEqual({ found: true, alreadyDeleted: false, title: 'Gallery item' });
    expect(widgetService.softDelete(id)).toMatchObject({ found: true, alreadyDeleted: true });
    expect(dirty).toEqual(['widgets']);
    expect(widgetService.listGallery().widgets).toEqual([]);
  });

  it('runs storage maintenance at most hourly', async () => {
    const [{ job }] = runtime.sweepJobs;
    const start = new Date('2026-10-01T00:00:00Z');
    await job.run({ now: start });
    const second = job.run({ now: new Date(start.getTime() + 30 * 60_000) });
    expect(second).toBeUndefined();
    await job.run({ now: new Date(start.getTime() + 61 * 60_000) });
  });
});

describe('Widget board access rules', () => {
  it('exempts only the header-less browser reads from the loopback token', () => {
    const id = `widget_${'a'.repeat(32)}`;
    expect(isWidgetBrowserCapabilityRead('GET', `/api/widgets/${id}.png`)).toBe(true);
    expect(isWidgetBrowserCapabilityRead('GET', `/api/widgets/${id}/state-stream`)).toBe(true);
    expect(isWidgetBrowserCapabilityRead('GET', `/api/widgets/${id}/state`)).toBe(false);
    expect(isWidgetBrowserCapabilityRead('POST', `/api/widgets/${id}.png`)).toBe(false);
  });

  it('refuses container-only writes on the public listener and nothing a browser needs', () => {
    const id = `widget_${'b'.repeat(32)}`;
    expect(isAgentOnlyWidgetWrite('POST', '/api/widgets')).toBe(true);
    expect(isAgentOnlyWidgetWrite('POST', '/api/widgets/directions')).toBe(true);
    const draw = `style_${'c'.repeat(32)}`;
    expect(isAgentOnlyWidgetWrite('POST', `/api/widgets/directions/${draw}/design-case`)).toBe(true);
    expect(isAgentOnlyWidgetWrite('GET', `/api/widgets/directions/${draw}`)).toBe(true);
    expect(isAgentOnlyWidgetWrite('POST', `/api/widgets/directions/${draw}/other`)).toBe(false);
    expect(isAgentOnlyWidgetWrite('GET', '/api/widgets/style-sets/journal/sample')).toBe(false);
    expect(isAgentOnlyWidgetWrite('PATCH', `/api/widgets/${id}`)).toBe(true);
    for (const action of [
      'finalize',
      'review-screenshot',
      'review-requests',
      'visual-review',
      'verify-map-routes',
      'verify-map-markers',
    ]) {
      expect(isAgentOnlyWidgetWrite('POST', `/api/widgets/${id}/${action}`)).toBe(true);
    }
    expect(isAgentOnlyWidgetWrite('GET', `/api/widgets/${id}/review-requests/review_${'c'.repeat(32)}`)).toBe(true);
    expect(isAgentOnlyWidgetWrite('POST', '/api/map-sources/osm-route')).toBe(true);
    expect(isAgentOnlyWidgetWrite('POST', `/api/widgets/${id}/send-prompt`)).toBe(false);
    expect(isAgentOnlyWidgetWrite('PUT', `/api/widgets/${id}/state`)).toBe(false);
    expect(isAgentOnlyWidgetWrite('GET', `/widget/${id}`)).toBe(false);
  });
});

describe('Host reviewer outlet address', () => {
  it('reaches the credential proxy on loopback unless it is bound to one address', () => {
    expect(hostReviewerBaseUrl(undefined, 3001, 'claude-oauth')).toBe('http://127.0.0.1:3001/claude-oauth');
    expect(hostReviewerBaseUrl('0.0.0.0', 3001, 'claude-oauth')).toBe('http://127.0.0.1:3001/claude-oauth');
    expect(hostReviewerBaseUrl('::', 3001, 'claude-oauth')).toBe('http://127.0.0.1:3001/claude-oauth');
    expect(hostReviewerBaseUrl('192.0.2.10', 4000, 'claude-oauth')).toBe('http://192.0.2.10:4000/claude-oauth');
    expect(hostReviewerBaseUrl('::1', 4000, 'claude-oauth')).toBe('http://[::1]:4000/claude-oauth');
    expect(hostReviewerBaseUrl('0.0.0.0', 3001, 'codex-oauth')).toBe('http://127.0.0.1:3001/codex-oauth');
  });
});

describe('Widget gallery refresh signal', () => {
  it('never fails the write it follows', () => {
    const failing = composeHostExtensions([widgetHostExtension], {
      recordEvent: () => 'event',
      capabilities: capabilities(() => {
        throw new Error('board not ready');
      }),
    });
    expect(failing.services).toHaveLength(1);
    const id = getDb()
      .prepare(
        `INSERT INTO widgets (id, created_by_agent_group, created_at, title, html, status)
         VALUES ('widget_${'c'.repeat(32)}', 'g', 1, 'x', '<p>x</p>', 'draft') RETURNING id`,
      )
      .get() as { id: string };
    expect(widgetService.softDelete(id.id)).toMatchObject({ found: true, alreadyDeleted: false });
  });
});
