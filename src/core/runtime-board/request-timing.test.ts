import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resetPerfMetrics, summarizePerf } from '../../shared/runtime-board/perf-metrics.js';
import { noteCacheResult, timingStage } from '../../shared/runtime-board/request-timing.js';
import { compressJsonResponses } from './http-compression.js';
import { instrumentRequest, looksLikeIdentifier, routeTemplate } from './request-timing.js';

describe('routeTemplate', () => {
  it('uses the known shape of core routes and drops every id and the query string', () => {
    expect(routeTemplate('/api/runtime-board/sessions/sess-1a2b3c4d5e/conversation')).toBe(
      '/api/runtime-board/sessions/:id/conversation',
    );
    expect(routeTemplate('/api/runtime-board/issues/0123456789abcdef0123456789abcdef')).toBe(
      '/api/runtime-board/issues/:id',
    );
    expect(routeTemplate('/api/runtime-board/snapshot')).toBe('/api/runtime-board/snapshot');
    expect(routeTemplate('/api/runtime-board/perf/summary')).toBe('/api/runtime-board/perf/summary');
  });

  it('keeps an extension prefix verbatim and normalizes what follows it', () => {
    const prefixes = ['/api/runtime-board/weather-alerts/'];
    expect(routeTemplate('/api/runtime-board/weather-alerts/overview', prefixes)).toBe(
      '/api/runtime-board/weather-alerts/overview',
    );
    expect(routeTemplate('/api/runtime-board/weather-alerts/forecast/12345678', prefixes)).toBe(
      '/api/runtime-board/weather-alerts/forecast/:id',
    );
  });

  it('collapses static files and unknown paths so a scanner cannot mint series', () => {
    expect(routeTemplate('/runtime/assets/index-4f9a1c2b.js')).toBe('/runtime/*');
    expect(routeTemplate('/wp-login.php')).toBe('(other)');
    expect(routeTemplate('/api/a/b/c/d/e/f/g/h')).toBe('/api/a/b/c/d/e/*');
  });

  it('treats numbers, uuids, hex and long random tokens as identifiers but not words', () => {
    for (const id of ['42', '123e4567-e89b-12d3-a456-426614174000', 'deadbeef12', 'Zk3pQ9x2Lm7Rt5Wy8Nb4V']) {
      expect(looksLikeIdentifier(id)).toBe(true);
    }
    for (const word of ['snapshot', 'weather-alerts', 'conversation', 'group-configs']) {
      expect(looksLikeIdentifier(word)).toBe(false);
    }
  });
});

describe('request timing wrapper', () => {
  let server: http.Server;
  let base: string;

  beforeEach(async () => {
    resetPerfMetrics();
    server = http.createServer((req, res) => {
      instrumentRequest(req, res, { extensionPrefixes: () => ['/api/ext/'] }, () => {
        compressJsonResponses(req, res);
        void (async () => {
          if (req.url?.startsWith('/api/ext/stream')) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: hi\n\n');
            setTimeout(() => res.end(), 20);
            return;
          }
          await timingStage('locate', () => new Promise((resolve) => setTimeout(resolve, 15)));
          noteCacheResult('weather-current', 'stale');
          const body = JSON.stringify({ rows: 'x'.repeat(4096) });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(body);
        })();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  const closed = () => new Promise((resolve) => setTimeout(resolve, 60));

  it('adds Server-Timing with the total, the stage and the cache result, also on a compressed body', async () => {
    const res = await fetch(`${base}/api/ext/rows/12345678?token=secret`);
    await res.text();
    expect(res.headers.get('content-encoding')).toBe('gzip');
    const header = res.headers.get('server-timing') ?? '';
    expect(header).toMatch(/^total;dur=\d/);
    expect(header).toMatch(/locate;dur=\d/);
    expect(header).toContain('cache-weather-current;desc="stale"');
    expect(header).not.toMatch(/secret|12345678|rows/);
  });

  it('aggregates under the route template, without the query string', async () => {
    await (await fetch(`${base}/api/ext/rows/12345678?token=secret`)).text();
    await closed();
    const rows = summarizePerf(5).requests;
    expect(rows.map((row) => row.name)).toEqual(['GET /api/ext/rows/:id']);
    expect(rows[0]).toMatchObject({ count: 1, outcomes: { '2xx': 1 } });
    expect(rows[0].bytes).toBeGreaterThan(0);
    expect(JSON.stringify(summarizePerf(5))).not.toContain('secret');
  });

  it('leaves a stream intact, stamps its first byte and does not count it as a request', async () => {
    const res = await fetch(`${base}/api/ext/stream`);
    expect(res.headers.get('server-timing')).toMatch(/^total;dur=/);
    expect(await res.text()).toBe('data: hi\n\n');
    await closed();
    expect(summarizePerf(5).requests).toEqual([]);
  });
});
