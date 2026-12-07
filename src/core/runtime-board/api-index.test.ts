import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { builtInHostRegistrations } from '../extension-runtime/built-in-registrations.js';
import { composeHostExtensions } from '../extension-runtime/compose.js';
import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import type { BoardRoute } from '../../shared/contracts/host-service.js';
import { endpointPathMatches, endpointSamplePath } from '../../shared/contracts/shared/board-endpoints.js';
import type { PanelApiIndexResponse } from '../../shared/contracts/shared/board-endpoints.js';
import { closeDb } from '../../shared/db/connection.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

import { CORE_READ_ENDPOINTS, CORE_WRITE_ENDPOINTS, buildPanelApiIndex, coreEndpoints } from './api-index.js';
import { matchRuntimeBoardRoute } from './routes.js';
import { startRuntimeBoardServer, type RuntimeBoardServer } from './server.js';
import { matchWriteRoute } from './write-routes.js';

const routes = builtInHostRegistrations.boardRoutes;

function claimingRoute(method: string, pathname: string) {
  return routes.find(
    (entry) => pathname.startsWith(entry.route.pathPrefix) && (entry.route.matches?.(method, pathname) ?? true),
  );
}

describe('core endpoints in the panel API index', () => {
  it('lists every read route kind at a path that kind answers', () => {
    for (const [kind, doc] of Object.entries(CORE_READ_ENDPOINTS)) {
      expect(matchRuntimeBoardRoute(endpointSamplePath(doc))?.kind, doc.path).toBe(kind);
    }
  });

  it('lists every write route kind with the method and path that kind answers', () => {
    for (const [kind, endpoint] of Object.entries(CORE_WRITE_ENDPOINTS)) {
      const route = matchWriteRoute(endpoint.method, endpointSamplePath(endpoint));
      expect(route && 'kind' in route ? route.kind : null, `${endpoint.method} ${endpoint.path}`).toBe(kind);
    }
  });

  it('keeps core endpoints out of the extension routes the board tries first', () => {
    for (const endpoint of coreEndpoints()) {
      const claimed = claimingRoute(endpoint.method, endpointSamplePath(endpoint));
      expect(claimed?.route.name, `${endpoint.method} ${endpoint.path}`).toBeUndefined();
    }
  });
});

describe('extension endpoints in the panel API index', () => {
  it('has every built-in board route list endpoints that route is the one to serve', () => {
    expect(routes.length).toBeGreaterThan(20);
    for (const { extensionId, route } of routes) {
      expect(route.endpoints.length, `${extensionId}/${route.name}`).toBeGreaterThan(0);
      for (const endpoint of route.endpoints) {
        const sample = endpointSamplePath(endpoint);
        expect(endpointPathMatches(endpoint.path, sample), sample).toBe(true);
        expect(claimingRoute(endpoint.method, sample)?.route, `${endpoint.method} ${sample}`).toBe(route);
      }
    }
  });

  it('builds one entry per method and path, with no endpoint listed twice', () => {
    const index = buildPanelApiIndex({
      extensionRoutes: routes.map((entry) => ({ module: entry.extensionId, route: entry.route })),
      localBrowserAuth: 'legacy',
      gates: {
        tokenExempt: () => false,
        localOpen: () => false,
        publicDenied: () => false,
        publicOpen: () => false,
        personOnly: () => false,
      },
    });
    const keys = index.endpoints.map((entry) => `${entry.method} ${entry.path}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(index.endpoints.length).toBe(
      coreEndpoints().length + routes.reduce((n, entry) => n + entry.route.endpoints.length, 0),
    );
    for (const entry of index.endpoints) expect(entry.purpose.trim(), entry.path).not.toBe('');
  });
});

describe('registering a board route', () => {
  const probe = (route: Partial<BoardRoute>, handle = vi.fn(async () => true)) =>
    composeHostExtensions(
      [
        defineHostExtension({
          id: 'probe',
          setup(api) {
            api.registerBoardRoute({ name: 'probe', pathPrefix: '/api/probe/', handle, ...route } as BoardRoute);
          },
        }),
      ],
      { recordEvent: () => 'e' },
    );

  it('fails without an endpoint list, with a bad pattern or with a path outside the prefix', () => {
    expect(() => probe({})).toThrow(/no endpoints listed/);
    expect(() => probe({ endpoints: [] })).toThrow(/no endpoints listed/);
    expect(() =>
      probe({ endpoints: [{ method: 'GET', path: '/api/probe/*/x', access: 'read', purpose: 'Probe.' }] }),
    ).toThrow(/only as the last segment/);
    expect(() =>
      probe({ endpoints: [{ method: 'GET', path: '/api/other', access: 'read', purpose: 'Probe.' }] }),
    ).toThrow(/outside the prefix/);
    expect(() => probe({ endpoints: [{ method: 'GET', path: '/api/probe/a', access: 'read', purpose: ' ' }] })).toThrow(
      /no purpose/,
    );
  });

  it('serves only the listed endpoints', async () => {
    const handle = vi.fn(async () => true);
    const runtime = probe(
      { endpoints: [{ method: 'GET', path: '/api/probe/items/:id', access: 'read', purpose: 'Probe.' }] },
      handle,
    );
    const route = runtime.boardRoutes[0]!.route;
    const call = (method: string, pathname: string) =>
      route.handle(method, pathname, {} as never, {} as never, {} as never);
    expect(await call('GET', '/api/probe/items/7')).toBe(true);
    expect(await call('GET', '/api/probe/items/7/')).toBe(true);
    expect(await call('POST', '/api/probe/items/7')).toBe(false);
    expect(await call('GET', '/api/probe/items')).toBe(false);
    expect(await call('GET', '/api/probe/items/7/more')).toBe(false);
    expect(handle).toHaveBeenCalledTimes(2);
  });
});

describe('GET /api/runtime-board/api-index', () => {
  const token = 'synthetic-api-index-token';
  let board: RuntimeBoardServer | undefined;

  afterEach(async () => {
    await board?.close();
    board = undefined;
    closeDb();
  });

  it('serves the core and extension endpoints with the gates the server applies, behind the loopback token', async () => {
    initMigratedTestDb();
    const route: BoardRoute = {
      name: 'pictures',
      pathPrefix: '/api/pictures/',
      endpoints: [
        { method: 'GET', path: '/api/pictures/:name', access: 'read', purpose: 'A picture.', response: 'PNG' },
        { method: 'POST', path: '/api/pictures/upload', access: 'write', purpose: 'Upload a picture.' },
      ],
      tokenExempt: (method, pathname) => method === 'GET' && pathname !== '/api/pictures/upload',
      publicDenied: (method) => method === 'POST',
      handle: async () => true,
    };
    board = await startRuntimeBoardServer({
      host: '127.0.0.1',
      port: 0,
      webDistDir: os.tmpdir(),
      loopbackToken: token,
      extensionRoutes: [route],
      extensionRouteModules: new Map([[route, 'pictures-ext']]),
    });
    const url = `${board.url}/api/runtime-board/api-index`;
    expect((await fetch(url)).status).toBe(403);

    const res = await fetch(url, { headers: { 'x-nanoclaw-loopback-token': token } });
    expect(res.status).toBe(200);
    const index = (await res.json()) as PanelApiIndexResponse;
    expect(index.version).toBe(1);
    expect(index.endpoints.filter((entry) => entry.module === 'pictures-ext')).toEqual([
      {
        method: 'GET',
        path: '/api/pictures/:name',
        access: 'read',
        module: 'pictures-ext',
        route: 'pictures',
        purpose: 'A picture.',
        response: 'PNG',
        auth: { local: 'host', public: 'session', agentCredential: true },
      },
      {
        method: 'POST',
        path: '/api/pictures/upload',
        access: 'write',
        module: 'pictures-ext',
        route: 'pictures',
        purpose: 'Upload a picture.',
        auth: { local: 'token', public: 'denied', agentCredential: true },
      },
    ]);
    const byPath = (method: string, path: string) =>
      index.endpoints.find((entry) => entry.method === method && entry.path === path);
    expect(byPath('GET', '/api/runtime-board/api-index')).toMatchObject({ module: 'core', route: 'api-index' });
    expect(byPath('GET', '/api/runtime-board/stream')?.auth).toEqual({
      local: 'host',
      public: 'session',
      agentCredential: true,
    });
    expect(byPath('POST', '/api/runtime-board/public-access')?.auth).toEqual({
      local: 'token',
      public: 'denied',
      agentCredential: false,
    });
    expect(byPath('GET', '/api/auth/passkeys')?.auth.agentCredential).toBe(false);
    expect(byPath('POST', '/api/auth/login')).toMatchObject({ module: 'core', route: 'auth', access: 'write' });
    expect(byPath('POST', '/api/auth/login')?.auth).toMatchObject({ local: 'host', public: 'denied' });
    expect(byPath('POST', '/api/runtime-board/sessions/:sessionId/stop-container')).toMatchObject({
      access: 'write',
      auth: { local: 'token', public: 'session', agentCredential: true },
    });
  });
});
