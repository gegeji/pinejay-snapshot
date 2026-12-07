import type Database from 'better-sqlite3';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { startRuntimeBoardServer, type RuntimeBoardServer } from '../../core/runtime-board/server.js';
import { resetSnapshotCacheForTests } from '../../core/runtime-board/snapshot-cache.js';
import { closeDb } from '../../shared/db/connection.js';
import { createWikiBoardRoute } from './board-route.js';
import { openWikiDb } from './db.js';
import { issueToken, verifyToken } from './external.js';
import { Library } from './library.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const LOOPBACK = 'fixed-loopback-token';
const API = '/api/runtime-board/wiki/';

let wiki: Database.Database;
let board: RuntimeBoardServer;
let port: number;
let secret: string;
let root: string;

function request(
  method: string,
  pathname: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: pathname,
        method,
        headers: {
          host: `127.0.0.1:${port}`,
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

beforeEach(async () => {
  initMigratedTestDb();
  resetSnapshotCacheForTests();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-external-board-'));
  fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><html><head></head><body>b</body></html>');
  wiki = openWikiDb(':memory:');
  const library = new Library(wiki, () => path.join(root, 'epub'));
  secret = issueToken(wiki, { label: 'Lody', actor: 'owner' }, new Date()).secret;
  board = await startRuntimeBoardServer({
    host: '127.0.0.1',
    port: 0,
    webDistDir: root,
    loopbackToken: LOOPBACK,
    extensionRoutes: [createWikiBoardRoute({ db: () => wiki, library: () => library })],
  });
  port = Number(new URL(board.url).port);
});

afterEach(async () => {
  await board.close();
  wiki.close();
  resetSnapshotCacheForTests();
  closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('the Lody token on the local listener', () => {
  it('reaches the ingest routes and nothing else of the board', async () => {
    const lody = { authorization: `Bearer ${secret}` };
    expect((await request('GET', `${API}external/tokens`, lody)).status).toBe(403);
    expect((await request('POST', `${API}external/tokens`, lody, {})).status).toBe(403);
    expect((await request('GET', `${API}pages`, lody)).status).toBe(403);
    expect((await request('GET', '/api/runtime-board/snapshot', lody)).status).toBe(403);
    expect(verifyToken(wiki, secret, new Date())).not.toBeNull();
    const handed = await request('POST', `${API}external/ingest`, lody, {
      requestId: 'board-test-0001',
      source: 'lody',
      sessionId: 'invented-session-1',
      sessionTitle: 'Invented',
      topic: 'Invented topic',
      request: { turnId: 't1' },
      turns: [{ id: 't1', role: 'user', author: 'You', text: 'Record this.', at: '2026-11-20T08:00:00Z' }],
    });
    expect(handed.status).toBe(202);
  });

  it('lets no Bearer caller issue, revoke or undo, while the operator panel session can', async () => {
    const other = { authorization: 'Bearer garbage' };
    expect((await request('POST', `${API}external/tokens`, other, {})).status).toBe(403);
    expect((await request('POST', `${API}external/tokens/tok_x/revoke`, other, {})).status).toBe(403);
    expect((await request('POST', `${API}external/ingests/xi_x/undo`, other, {})).status).toBe(403);
    expect(verifyToken(wiki, secret, new Date())).not.toBeNull();
    const panel = await request('POST', `${API}external/tokens`, { 'x-nanoclaw-loopback-token': LOOPBACK }, {});
    expect(panel.status).toBe(200);
    expect(verifyToken(wiki, secret, new Date())).toBeNull();
  });
});
