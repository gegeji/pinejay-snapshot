import fs from 'node:fs';
import http from 'http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createChronicleAgentQueryHandler, type ChronicleAgentReader } from './agent-query-route.js';
import { _resetConnectionForTest } from '../db/connection.js';
import { applyReadOp } from '../db/dispatch.js';
import { openMigratedChronicleDb } from '../db/test-support.js';
import type { ChronicleQueryResult } from '../db/types.js';

describe('createChronicleAgentQueryHandler', () => {
  let server: http.Server;
  let base: string;
  let reader: ChronicleAgentReader;
  const authHeaders = { 'content-type': 'application/json', authorization: 'Bearer good' };

  function start(r: ChronicleAgentReader, agentGroupId = 'chronicle_agent'): Promise<void> {
    reader = r;
    server = http.createServer(
      createChronicleAgentQueryHandler({
        resolveBearerIdentity: (bearer) => (bearer === 'good' ? { agentGroupId, sessionId: 'session-1' } : null),
        reader: (input) => reader(input),
      }),
    );
    return new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        base = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  }

  afterEach(() => {
    server?.close();
  });

  it('POST /chronicle/query dispatches {op, argv} to the reader and returns its result', async () => {
    const spy = vi.fn((): ChronicleQueryResult => ({
      ok: true,
      payload: { columns: ['id'], rows: [{ id: 1 }] },
      durationMs: 2,
    }));
    await start(spy);
    const res = await fetch(`${base}/chronicle/query`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ op: 'query-events', argv: ['--since', '2026-05-01'] }),
    });
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledWith({ op: 'query-events', argv: ['--since', '2026-05-01'] });
    const body = (await res.json()) as ChronicleQueryResult;
    expect(body.ok).toBe(true);
  });

  it('defaults argv to [] so zero-arg ops can be called with just {op}', async () => {
    const spy = vi.fn((): ChronicleQueryResult => ({ ok: true, payload: { sections: [] }, durationMs: 1 }));
    await start(spy);
    const res = await fetch(`${base}/chronicle/query`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ op: 'stats' }),
    });
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledWith({ op: 'stats', argv: [] });
  });

  it('maps UNKNOWN_OP to HTTP 400', async () => {
    await start(() => ({ ok: false, error: 'no such op', code: 'UNKNOWN_OP' }));
    const res = await fetch(`${base}/chronicle/query`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ op: 'bogus' }),
    });
    expect(res.status).toBe(400);
  });

  it('maps CHRONICLE_NOT_FOUND to HTTP 404 with the body unchanged', async () => {
    await start(() => ({ ok: false, error: 'no such event 999', code: 'CHRONICLE_NOT_FOUND' }));
    const res = await fetch(`${base}/chronicle/query`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ op: 'get-event', argv: ['999'] }),
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as ChronicleQueryResult;
    expect(body).toEqual({ ok: false, error: 'no such event 999', code: 'CHRONICLE_NOT_FOUND' });
  });

  it('rejects a missing op with 400 and never calls the reader', async () => {
    const spy = vi.fn((): ChronicleQueryResult => ({ ok: true, payload: {}, durationMs: 0 }));
    await start(spy);
    const res = await fetch(`${base}/chronicle/query`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ argv: [] }),
    });
    expect(res.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });

  it('maps a typed input error to HTTP 400 + CHRONICLE_INVALID_INPUT', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-query-route-'));
    openMigratedChronicleDb(path.join(dir, 'chronicle.db'));
    try {
      await start((input) => applyReadOp(input));
      const res = await fetch(`${base}/chronicle/query`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ op: 'query-clarification-requests', argv: ['open', 'x'] }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as ChronicleQueryResult;
      expect(body.ok).toBe(false);
      if (body.ok) throw new Error('expected failure');
      expect(body.code).toBe('CHRONICLE_INVALID_INPUT');
    } finally {
      _resetConnectionForTest();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['query-traces', []],
    ['query-run-activity', []],
    ['query-sql', ['SELECT raw_prompt FROM agent_traces LIMIT 1']],
    ['query-sql', ['select * from "AGENT_TRACES_FTS"']],
    ['query-sql', ['SELECT result_json FROM main.chronicle_read_log']],
  ])('refuses %s %j from every container group before the reader runs', async (op, argv) => {
    const spy = vi.fn((): ChronicleQueryResult => ({ ok: true, payload: {}, durationMs: 0 }));
    await start(spy, 'chronicle_auditor');
    const res = await fetch(`${base}/chronicle/query`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ op, argv }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ ok: false, code: 'CHRONICLE_QUERY_FORBIDDEN' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('refuses a group outside the Chronicle groups even with a valid bearer', async () => {
    const spy = vi.fn((): ChronicleQueryResult => ({ ok: true, payload: {}, durationMs: 0 }));
    await start(spy, 'qa2_agent');
    const res = await fetch(`${base}/chronicle/query`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ op: 'stats' }),
    });
    expect(res.status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
  });

  it('lets the read-only web advisor run ordinary queries', async () => {
    const spy = vi.fn((): ChronicleQueryResult => ({ ok: true, payload: { rows: [] }, durationMs: 0 }));
    await start(spy, 'chronicle_web_agent');
    const res = await fetch(`${base}/chronicle/query`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ op: 'query-sql', argv: ['SELECT id FROM events LIMIT 1'] }),
    });
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledOnce();
  });

  it('rejects GET (read path is POST-only) with 404', async () => {
    const spy = vi.fn((): ChronicleQueryResult => ({ ok: true, payload: {}, durationMs: 0 }));
    await start(spy);
    const res = await fetch(`${base}/chronicle/query`, { method: 'GET' });
    expect(res.status).toBe(404);
    expect(spy).not.toHaveBeenCalled();
  });

  it('requires bearer identity before executing a query', async () => {
    const spy = vi.fn((): ChronicleQueryResult => ({ ok: true, payload: {}, durationMs: 0 }));
    await start(spy);
    const res = await fetch(`${base}/chronicle/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'stats' }),
    });
    expect(res.status).toBe(401);
    expect(spy).not.toHaveBeenCalled();
  });
});
