import http from 'http';
import { once } from 'events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

import {
  parseEnqueueBody,
  parseQueryBody,
  createChronicleHostHandler,
  READ_ONLY_ACTORS,
} from './chronicle-host-endpoint.js';
import * as reader from './chronicle-reader.js';
import { configurePathsForTest, _resetForTest, _flushForTest } from '../chronicle-writer.js';
import { applyInitSchema } from '../db/schema.js';

describe('parseEnqueueBody', () => {
  it('accepts {op, argv, actor}', () => {
    expect(parseEnqueueBody({ op: 'add-fragment', argv: ['hi'], actor: 'personal-tool' })).toEqual({
      ok: true,
      value: { op: 'add-fragment', argv: ['hi'], actor: 'personal-tool' },
    });
  });

  it('rejects non-object body', () => {
    expect(parseEnqueueBody(null)).toMatchObject({ ok: false });
    expect(parseEnqueueBody('string')).toMatchObject({ ok: false });
    expect(parseEnqueueBody(42)).toMatchObject({ ok: false });
  });

  it('rejects missing op / actor / argv', () => {
    expect(parseEnqueueBody({ argv: [], actor: 'a' })).toMatchObject({ ok: false, reason: 'missing-op' });
    expect(parseEnqueueBody({ op: 'x', actor: 'a' })).toMatchObject({ ok: false, reason: 'missing-argv' });
    expect(parseEnqueueBody({ op: 'x', argv: [] })).toMatchObject({ ok: false, reason: 'missing-actor' });
  });

  it('rejects non-string argv element', () => {
    expect(parseEnqueueBody({ op: 'x', argv: ['a', 42], actor: 'a' })).toMatchObject({
      ok: false,
      reason: 'argv-non-string-element',
    });
  });
});

describe('parseQueryBody', () => {
  it('accepts {op, argv}', () => {
    expect(parseQueryBody({ op: 'query-person', argv: ['Foo'] })).toEqual({
      ok: true,
      value: { op: 'query-person', argv: ['Foo'] },
    });
  });

  it('rejects missing op / argv', () => {
    expect(parseQueryBody({ argv: [] })).toMatchObject({ ok: false, reason: 'missing-op' });
    expect(parseQueryBody({ op: 'x' })).toMatchObject({ ok: false, reason: 'missing-argv' });
  });
});

async function startEphemeral(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(createChronicleHostHandler());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('ephemeral bind failed');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function fetchJson(url: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, body };
}

describe('chronicle-host-endpoint handler', () => {
  it('returns 405 on non-POST', async () => {
    const srv = await startEphemeral();
    try {
      const res = await fetchJson(`${srv.url}/enqueue`, { method: 'GET' });
      expect(res.status).toBe(405);
    } finally {
      await srv.close();
    }
  });

  it('returns 404 on unknown path', async () => {
    const srv = await startEphemeral();
    try {
      const res = await fetchJson(`${srv.url}/nope`, { method: 'POST', body: '{}' });
      expect(res.status).toBe(404);
    } finally {
      await srv.close();
    }
  });

  it('returns 400 on malformed JSON body', async () => {
    const srv = await startEphemeral();
    try {
      const res = await fetchJson(`${srv.url}/enqueue`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'not-json',
      });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ ok: false });
    } finally {
      await srv.close();
    }
  });

  it('returns 400 on missing fields in /enqueue body', async () => {
    const srv = await startEphemeral();
    try {
      const res = await fetchJson(`${srv.url}/enqueue`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'add-fragment' }),
      });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ ok: false, error: 'missing-argv' });
    } finally {
      await srv.close();
    }
  });

  it('returns 400 on UNKNOWN_OP from chronicleApply', async () => {
    const srv = await startEphemeral();
    try {
      const res = await fetchJson(`${srv.url}/enqueue`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'nonexistent-op-xyz', argv: [], actor: 'test' }),
      });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ ok: false, code: 'UNKNOWN_OP' });
    } finally {
      await srv.close();
    }
  });

  it('returns 400 on UNKNOWN_OP from chronicleRead', async () => {
    const srv = await startEphemeral();
    try {
      const res = await fetchJson(`${srv.url}/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'nonexistent-query-xyz', argv: [] }),
      });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ ok: false, code: 'UNKNOWN_OP' });
    } finally {
      await srv.close();
    }
  });

  it('returns 200 + payload on a successful read', async () => {
    const fakeResult = {
      ok: true as const,
      payload: { columns: ['x'], rows: [{ x: 'hi' }] },
      durationMs: 0,
    };
    const spy = vi.spyOn(reader, 'apply').mockReturnValue(fakeResult);
    const srv = await startEphemeral();
    try {
      const res = await fetchJson(`${srv.url}/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'query-events', argv: [] }),
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual(fakeResult);
    } finally {
      await srv.close();
      spy.mockRestore();
    }
  });
});

describe('READ_ONLY_ACTORS allowlist', () => {
  it('contains chronicle_web_agent', () => {
    expect(READ_ONLY_ACTORS.has('chronicle_web_agent')).toBe(true);
  });

  it('/enqueue with a read-only actor returns 403 and never writes', async () => {
    const srv = await startEphemeral();
    try {
      const res = await fetchJson(`${srv.url}/enqueue`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          op: 'nonexistent-op-xyz',
          argv: [],
          actor: 'chronicle_web_agent',
        }),
      });
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ ok: false });
      expect(JSON.stringify(res.body)).toMatch(/read-only/i);
    } finally {
      await srv.close();
    }
  });

  it('/query is unaffected for read-only actors (still returns 200/400 per op)', async () => {
    const fakeResult = {
      ok: true as const,
      payload: { columns: ['x'], rows: [] },
      durationMs: 0,
    };
    const spy = vi.spyOn(reader, 'apply').mockReturnValue(fakeResult);
    const srv = await startEphemeral();
    try {
      const res = await fetchJson(`${srv.url}/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'query-events', argv: [], actor: 'chronicle_web_agent' }),
      });
      expect(res.status).toBe(200);
    } finally {
      await srv.close();
      spy.mockRestore();
    }
  });

  it('/enqueue with a normal (non-read-only) actor is not blocked at 403', async () => {
    const srv = await startEphemeral();
    try {
      const res = await fetchJson(`${srv.url}/enqueue`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'nonexistent-op-xyz', argv: [], actor: 'chronicle_agent' }),
      });
      expect(res.status).not.toBe(403);
    } finally {
      await srv.close();
    }
  });
});

describe('chronicle-host-endpoint integration (real chronicle.db)', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = mkdtempSync(path.join(tmpdir(), 'chronicle-host-endpoint-'));
    const dbPath = path.join(testDir, 'chronicle.db');
    const db = new Database(dbPath);
    applyInitSchema(db);
    db.close();
    configurePathsForTest({ dbPath });
  });

  afterEach(() => {
    _resetForTest();
    rmSync(testDir, { recursive: true, force: true });
  });

  it('add-fragment via /enqueue lands a row visible to /query', async () => {
    const srv = await startEphemeral();
    try {
      const writeRes = await fetchJson(`${srv.url}/enqueue`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          op: 'add-fragment',
          argv: ['integration-test fragment text', '[]', '2026-05-27', 'self'],
          actor: 'personal-tool-test',
        }),
      });
      expect(writeRes.status).toBe(200);
      expect(writeRes.body).toMatchObject({ ok: true });

      await _flushForTest();

      const readRes = await fetchJson(`${srv.url}/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'search', argv: ['integration-test'] }),
      });
      expect(readRes.status).toBe(200);
      expect(readRes.body).toMatchObject({ ok: true });
      const bodyStr = JSON.stringify(readRes.body);
      expect(bodyStr).toContain('integration-test');
    } finally {
      await srv.close();
    }
  });

  it('dispatches restore-statement from the Host endpoint to the writer', async () => {
    const srv = await startEphemeral();
    try {
      const res = await fetchJson(`${srv.url}/enqueue`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'restore-statement', argv: ['999999', '撤错了'], actor: 'ops-maintenance' }),
      });
      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({ ok: false, code: 'CHRONICLE_INVALID_INPUT' });
      expect(JSON.stringify(res.body)).toContain('statement 999999 not found');
    } finally {
      await srv.close();
    }
  });

  it('actor is attributed in audit_log', async () => {
    const srv = await startEphemeral();
    try {
      await fetchJson(`${srv.url}/enqueue`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          op: 'add-fragment',
          argv: ['audit-test fragment', '[]', '2026-05-27', 'self'],
          actor: 'personal-tool-actor-marker',
        }),
      });
      await _flushForTest();

      const dbPath = path.join(testDir, 'chronicle.db');
      const ro = new Database(dbPath, { readonly: true });
      const row = ro
        .prepare(`SELECT actor FROM audit_log WHERE actor = 'personal-tool-actor-marker' ORDER BY id DESC LIMIT 1`)
        .get() as { actor: string } | undefined;
      ro.close();
      expect(row?.actor).toBe('personal-tool-actor-marker');
    } finally {
      await srv.close();
    }
  });
});
