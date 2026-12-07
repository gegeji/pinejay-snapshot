import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'http';
import zlib from 'zlib';

export const MIN_COMPRESSED_BYTES = 1024;

export function acceptsGzip(header: string | string[] | undefined): boolean {
  if (!header) return false;
  const value = Array.isArray(header) ? header.join(',') : header;
  let gzip: number | null = null;
  let wildcard: number | null = null;
  for (const part of value.split(',')) {
    const [rawName, ...params] = part.trim().split(';');
    const name = rawName.trim().toLowerCase();
    let q = 1;
    for (const param of params) {
      const [key, raw] = param.trim().split('=');
      if (key?.trim().toLowerCase() === 'q') q = Number(raw);
    }
    if (!Number.isFinite(q)) q = 0;
    if (name === 'gzip' || name === 'x-gzip') gzip = q;
    else if (name === '*') wildcard = q;
  }
  return (gzip ?? wildcard ?? 0) > 0;
}

export function entityTagForRequest(req: IncomingMessage, etag: string, bodyBytes: number): string {
  const compressed =
    acceptsGzip(req.headers['accept-encoding']) && req.method !== 'HEAD' && bodyBytes >= MIN_COMPRESSED_BYTES;
  return compressed && !etag.startsWith('W/') ? `W/${etag}` : etag;
}

function headerValue(headers: OutgoingHttpHeaders | undefined, name: string): unknown {
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
}

function withoutHeader(headers: OutgoingHttpHeaders | undefined, name: string): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() !== name) out[key] = value;
  }
  return out;
}

type EndCallback = () => void;

export function compressJsonResponses(req: IncomingMessage, res: ServerResponse): void {
  if (!acceptsGzip(req.headers['accept-encoding']) || req.method === 'HEAD') return;

  const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => ServerResponse;
  const write = res.write.bind(res) as (...args: unknown[]) => boolean;
  const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
  let pending: { statusCode: number; statusMessage?: string; headers?: OutgoingHttpHeaders } | null = null;
  let passThrough = false;

  const flushHead = (): void => {
    if (!pending) return;
    const head = pending;
    pending = null;
    if (head.statusMessage !== undefined) writeHead(head.statusCode, head.statusMessage, head.headers);
    else writeHead(head.statusCode, head.headers);
  };

  res.writeHead = ((statusCode: number, reasonOrHeaders?: unknown, maybeHeaders?: unknown) => {
    if (passThrough) return writeHead(statusCode, reasonOrHeaders, maybeHeaders);
    const statusMessage = typeof reasonOrHeaders === 'string' ? reasonOrHeaders : undefined;
    const headers = typeof reasonOrHeaders === 'string' ? maybeHeaders : reasonOrHeaders;
    if (headers !== undefined && (Array.isArray(headers) || typeof headers !== 'object' || headers === null)) {
      passThrough = true;
      return writeHead(statusCode, reasonOrHeaders, maybeHeaders);
    }
    pending = { statusCode, statusMessage, headers: headers as OutgoingHttpHeaders | undefined };
    return res;
  }) as typeof res.writeHead;

  res.write = ((...args: unknown[]) => {
    passThrough = true;
    flushHead();
    return write(...args);
  }) as typeof res.write;

  res.end = ((chunk?: unknown, encodingOrCallback?: unknown, maybeCallback?: unknown) => {
    if (passThrough) return end(chunk, encodingOrCallback, maybeCallback);
    passThrough = true;
    const callback = (
      typeof chunk === 'function'
        ? chunk
        : typeof encodingOrCallback === 'function'
          ? encodingOrCallback
          : maybeCallback
    ) as EndCallback | undefined;
    const encoding = typeof encodingOrCallback === 'string' ? (encodingOrCallback as BufferEncoding) : 'utf8';
    const body =
      typeof chunk === 'string'
        ? Buffer.from(chunk, encoding)
        : chunk instanceof Uint8Array
          ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          : null;
    const head = pending ?? { statusCode: res.statusCode, headers: undefined };
    const contentType = String(headerValue(head.headers, 'content-type') ?? res.getHeader('content-type') ?? '');
    const declaredEncoding = headerValue(head.headers, 'content-encoding') ?? res.getHeader('content-encoding');
    if (
      !body ||
      body.length < MIN_COMPRESSED_BYTES ||
      !/^application\/json\b/i.test(contentType) ||
      declaredEncoding !== undefined ||
      head.statusCode === 204 ||
      head.statusCode === 304
    ) {
      flushHead();
      return end(chunk, encodingOrCallback, maybeCallback);
    }
    pending = null;
    zlib.gzip(body, (err, compressed) => {
      if (res.headersSent || res.writableEnded || res.destroyed) {
        callback?.();
        return;
      }
      if (err) {
        pending = head;
        flushHead();
        end(body, callback);
        return;
      }
      const vary = res.getHeader('vary') ?? headerValue(head.headers, 'vary');
      const headers = withoutHeader(withoutHeader(head.headers, 'content-length'), 'vary');
      res.removeHeader('content-length');
      headers['content-encoding'] = 'gzip';
      for (const key of Object.keys(headers)) {
        const tag = headers[key];
        if (key.toLowerCase() === 'etag' && typeof tag === 'string' && !tag.startsWith('W/')) headers[key] = `W/${tag}`;
      }
      headers['content-length'] = compressed.length;
      headers.vary = vary ? `${String(vary)}, Accept-Encoding` : 'Accept-Encoding';
      if (head.statusMessage !== undefined) writeHead(head.statusCode, head.statusMessage, headers);
      else writeHead(head.statusCode, headers);
      end(compressed, callback);
    });
    return res;
  }) as typeof res.end;
}
