import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { acceptedEncodings, serveRuntimeApp } from './static-assets.js';

const JS = `console.log(${JSON.stringify('x'.repeat(4000))});\n`;
const HTML = '<!doctype html><html><head><title>t</title></head><body>board</body></html>';
let dist: string;
let server: http.Server;
let base: string;
let token: string | null = 'tok-1';

beforeAll(async () => {
  dist = fs.mkdtempSync(path.join(os.tmpdir(), 'static-assets-'));
  fs.mkdirSync(path.join(dist, 'assets'));
  fs.writeFileSync(path.join(dist, 'index.html'), HTML);
  fs.writeFileSync(path.join(dist, 'assets', 'app-abc.js'), JS);
  fs.writeFileSync(path.join(dist, 'assets', 'app-abc.js.br'), zlib.brotliCompressSync(JS));
  fs.writeFileSync(path.join(dist, 'assets', 'app-abc.js.gz'), zlib.gzipSync(JS));
  fs.writeFileSync(path.join(dist, 'assets', 'gz-only.css'), 'a{color:red}'.repeat(200));
  fs.writeFileSync(path.join(dist, 'assets', 'gz-only.css.gz'), zlib.gzipSync('a{color:red}'.repeat(200)));
  fs.writeFileSync(path.join(dist, 'assets', 'plain.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  server = http.createServer((req, res) => {
    serveRuntimeApp(req, res, dist, new URL(req.url ?? '/', 'http://x').pathname, token);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dist, { recursive: true, force: true });
});

function get(
  pathname: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    http
      .get(base + pathname, { headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      })
      .on('error', reject);
  });
}

describe('hashed asset encoding', () => {
  it('sends the brotli sibling when accepted, with the original type and a Vary header', async () => {
    const res = await get('/runtime/assets/app-abc.js', { 'accept-encoding': 'gzip, deflate, br' });
    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('br');
    expect(res.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(res.headers['vary']).toBe('Accept-Encoding');
    expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(zlib.brotliDecompressSync(res.body).toString()).toBe(JS);
  });

  it('falls back to gzip when brotli is not accepted or has no sibling', async () => {
    const gzip = await get('/runtime/assets/app-abc.js', { 'accept-encoding': 'gzip' });
    expect(gzip.headers['content-encoding']).toBe('gzip');
    expect(zlib.gunzipSync(gzip.body).toString()).toBe(JS);
    const noBr = await get('/runtime/assets/gz-only.css', { 'accept-encoding': 'br, gzip' });
    expect(noBr.headers['content-encoding']).toBe('gzip');
    expect(noBr.headers['content-type']).toBe('text/css; charset=utf-8');
  });

  it('sends the original bytes without Accept-Encoding, with q=0, or when no sibling exists', async () => {
    const unencoded: Array<Record<string, string>> = [
      {},
      { 'accept-encoding': 'br;q=0, gzip;q=0' },
      { 'accept-encoding': 'identity' },
    ];
    for (const headers of unencoded) {
      const res = await get('/runtime/assets/app-abc.js', headers);
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.body.toString()).toBe(JS);
    }
    const plain = await get('/runtime/assets/plain.svg', { 'accept-encoding': 'br, gzip' });
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.headers['content-type']).toBe('image/svg+xml');
    expect(plain.headers['vary']).toBe('Accept-Encoding');
  });

  it('does not expose a sibling as an asset, and keeps traversal blocked', async () => {
    expect((await get('/runtime/assets/app-abc.js.br', { 'accept-encoding': 'br' })).status).toBe(404);
    expect((await get('/runtime/assets/app-abc.js.gz')).status).toBe(404);
    expect((await get('/runtime/..%2f..%2fetc%2fpasswd')).status).toBe(404);
  });

  it('parses q-values and wildcards', () => {
    expect([...acceptedEncodings('br;q=0, *;q=0.5')]).toEqual(['gzip']);
    expect([...acceptedEncodings('*')].sort()).toEqual(['br', 'gzip']);
    expect([...acceptedEncodings(undefined)]).toEqual([]);
  });
});

describe('index.html validators', () => {
  it('carries an ETag over the injected page and answers 304 for a matching If-None-Match', async () => {
    const first = await get('/runtime/');
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe('no-cache');
    expect(first.body.toString()).toContain('content="tok-1"');
    const etag = first.headers.etag as string;
    expect(etag).toMatch(/^W\/"[\w-]+"$/);

    const again = await get('/runtime/', { 'if-none-match': etag });
    expect(again.status).toBe(304);
    expect(again.body.length).toBe(0);
    expect(again.headers.etag).toBe(etag);
    expect((await get('/runtime/', { 'if-none-match': `${etag}, "other"` })).status).toBe(304);
    expect((await get('/runtime/', { 'if-none-match': '"other"' })).status).toBe(200);
  });

  it('changes the tag when the injected token changes, and serves unknown paths as the SPA shell', async () => {
    const before = (await get('/runtime/')).headers.etag;
    token = 'tok-2';
    const after = await get('/runtime/some/route', { 'if-none-match': before as string });
    token = 'tok-1';
    expect(after.status).toBe(200);
    expect(after.headers.etag).not.toBe(before);
  });

  it('omits the token for the public listener but still validates', async () => {
    token = null;
    try {
      const res = await get('/runtime/');
      expect(res.body.toString()).toBe(HTML);
      expect((await get('/runtime/', { 'if-none-match': res.headers.etag as string })).status).toBe(304);
    } finally {
      token = 'tok-1';
    }
  });
});
