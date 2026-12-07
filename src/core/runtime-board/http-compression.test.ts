import http from 'http';
import type { AddressInfo } from 'net';
import zlib from 'zlib';
import { afterEach, describe, expect, it } from 'vitest';

import { MIN_COMPRESSED_BYTES, acceptsGzip, compressJsonResponses } from './http-compression.js';

const BIG = JSON.stringify({ rows: Array.from({ length: 200 }, (_, index) => ({ index, label: `row ${index}` })) });
let server: http.Server | null = null;

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
});

async function serve(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<number> {
  server = http.createServer((req, res) => {
    compressJsonResponses(req, res);
    handler(req, res);
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return (server!.address() as AddressInfo).port;
}

function get(
  port: number,
  acceptEncoding?: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/', headers: acceptEncoding ? { 'accept-encoding': acceptEncoding } : {} },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      },
    );
    req.on('error', reject);
  });
}

describe('acceptsGzip', () => {
  it.each([
    ['gzip, deflate, br', true],
    ['br;q=1.0, gzip;q=0.5', true],
    ['*', true],
    ['gzip;q=0', false],
    ['identity', false],
    ['*;q=0, gzip', true],
    ['gzip;q=0, *', false],
  ])('%s → %s', (header, expected) => {
    expect(acceptsGzip(header)).toBe(expected);
  });

  it('is false without the header', () => {
    expect(acceptsGzip(undefined)).toBe(false);
  });
});

describe('compressJsonResponses', () => {
  it('gzips a JSON body sent with writeHead and end', async () => {
    const port = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(BIG);
    });
    const res = await get(port, 'gzip, deflate');
    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(res.headers.vary).toBe('Accept-Encoding');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(Number(res.headers['content-length'])).toBe(res.body.length);
    expect(zlib.gunzipSync(res.body).toString('utf8')).toBe(BIG);
  });

  it('gzips a JSON body whose headers were set with setHeader, keeping an existing Vary', async () => {
    const port = await serve((_req, res) => {
      res.statusCode = 201;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Vary', 'Cookie');
      res.end(Buffer.from(BIG));
    });
    const res = await get(port, 'gzip');
    expect(res.status).toBe(201);
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(res.headers.vary).toBe('Cookie, Accept-Encoding');
    expect(zlib.gunzipSync(res.body).toString('utf8')).toBe(BIG);
  });

  it('leaves the body alone for clients without gzip, small bodies and non-JSON types', async () => {
    let body = BIG;
    let type = 'application/json';
    const port = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': type });
      res.end(body);
    });
    expect((await get(port)).headers['content-encoding']).toBeUndefined();
    expect((await get(port)).body.toString('utf8')).toBe(BIG);

    body = JSON.stringify({ ok: true });
    expect(body.length).toBeLessThan(MIN_COMPRESSED_BYTES);
    expect((await get(port, 'gzip')).headers['content-encoding']).toBeUndefined();

    body = BIG;
    type = 'text/html; charset=utf-8';
    const html = await get(port, 'gzip');
    expect(html.headers['content-encoding']).toBeUndefined();
    expect(html.body.toString('utf8')).toBe(BIG);
  });

  it('passes streamed responses such as SSE through untouched', async () => {
    const port = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${BIG}\n\n`);
      res.end();
    });
    const res = await get(port, 'gzip');
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body.toString('utf8')).toBe(`data: ${BIG}\n\n`);
  });

  it('lets a second response sent while compressing win instead of throwing', async () => {
    const port = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(BIG);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'late failure' }));
      }
    });
    const res = await get(port, 'gzip');
    expect(res.status).toBe(500);
    expect(res.body.toString('utf8')).toBe(JSON.stringify({ error: 'late failure' }));
    expect((await get(port, 'gzip')).status).toBe(500);
  });

  it('drops the compressed body quietly when the response was destroyed meanwhile', async () => {
    let finished: () => void = () => undefined;
    const done = new Promise<void>((resolve) => (finished = resolve));
    const port = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(BIG, () => finished());
      res.destroy();
    });
    await get(port, 'gzip').catch(() => undefined);
    await done;
  });

  it('does not encode twice when a route already set Content-Encoding', async () => {
    const pre = zlib.gzipSync(BIG);
    const port = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.end(pre);
    });
    const res = await get(port, 'gzip');
    expect(zlib.gunzipSync(res.body).toString('utf8')).toBe(BIG);
  });
});
