import crypto from 'crypto';
import fs from 'fs';
import type { IncomingMessage, ServerResponse } from 'http';
import path from 'path';

const PRECOMPRESSED_EXTENSIONS = new Set(['.js', '.css', '.svg']);
const SIBLING_SUFFIXES = ['.br', '.gz'];

type ContentEncoding = 'br' | 'gzip';

function plain(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache' });
  res.end(body);
}

function contentTypeFor(filePath: string): string {
  if (filePath.endsWith('.html')) return 'text/html; charset=utf-8';
  if (filePath.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (filePath.endsWith('.css')) return 'text/css; charset=utf-8';
  if (filePath.endsWith('.svg')) return 'image/svg+xml';
  return 'application/octet-stream';
}

export function acceptedEncodings(header: string | string[] | undefined): Set<ContentEncoding> {
  const out = new Set<ContentEncoding>();
  if (!header) return out;
  const values = new Map<string, number>();
  for (const part of (Array.isArray(header) ? header.join(',') : header).split(',')) {
    const [rawName, ...params] = part.trim().split(';');
    let q = 1;
    for (const param of params) {
      const [key, raw] = param.trim().split('=');
      if (key?.trim().toLowerCase() === 'q') q = Number(raw);
    }
    values.set(rawName.trim().toLowerCase(), Number.isFinite(q) ? q : 0);
  }
  const wildcard = values.get('*') ?? 0;
  if ((values.get('br') ?? wildcard) > 0) out.add('br');
  if ((values.get('gzip') ?? values.get('x-gzip') ?? wildcard) > 0) out.add('gzip');
  return out;
}

function safeStaticPath(root: string, requestPath: string): string | null {
  const relative = requestPath.replace(/^\/runtime\/?/, '') || 'index.html';
  let decoded: string;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    return null;
  }
  const target = path.resolve(root, decoded);
  const resolvedRoot = path.resolve(root);
  if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${path.sep}`)) return null;
  return target;
}

function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const bare = (tag: string) => tag.trim().replace(/^W\//, '');
  return (Array.isArray(header) ? header.join(',') : header)
    .split(',')
    .some((tag) => tag.trim() === '*' || bare(tag) === bare(etag));
}

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function serveIndex(req: IncomingMessage, res: ServerResponse, filePath: string, loopbackToken: string | null): void {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      plain(res, 404, 'runtime board frontend is not built');
      return;
    }
    let body = data.toString('utf8');
    if (loopbackToken !== null) {
      const meta = `<meta name="nanoclaw-loopback-token" content="${loopbackToken}">`;
      body = body.includes('</head>') ? body.replace('</head>', `  ${meta}\n</head>`) : `${meta}${body}`;
    }
    const etag = `W/"${crypto.createHash('sha256').update(body).digest('base64url').slice(0, 27)}"`;
    const headers = { 'cache-control': 'no-cache', etag };
    if (etagMatches(req.headers['if-none-match'], etag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, { ...headers, 'content-type': contentTypeFor(filePath) });
    res.end(body);
  });
}

function serveAsset(req: IncomingMessage, res: ServerResponse, filePath: string): void {
  const headers: Record<string, string> = {
    'content-type': contentTypeFor(filePath),
    'cache-control': 'public, max-age=31536000, immutable',
  };
  let sendPath = filePath;
  if (PRECOMPRESSED_EXTENSIONS.has(path.extname(filePath))) {
    headers.vary = 'Accept-Encoding';
    const accepted = acceptedEncodings(req.headers['accept-encoding']);
    const choice: Array<[ContentEncoding, string]> = [
      ['br', '.br'],
      ['gzip', '.gz'],
    ];
    for (const [encoding, suffix] of choice) {
      if (accepted.has(encoding) && isFile(filePath + suffix)) {
        sendPath = filePath + suffix;
        headers['content-encoding'] = encoding;
        break;
      }
    }
  }
  fs.readFile(sendPath, (err, data) => {
    if (err) {
      plain(res, 404, 'runtime board frontend is not built');
      return;
    }
    headers['content-length'] = String(data.length);
    res.writeHead(200, headers);
    res.end(data);
  });
}

export function isRuntimeStaticFile(webDistDir: string, requestPath: string): boolean {
  if (requestPath !== '/runtime' && !requestPath.startsWith('/runtime/')) return false;
  const target = safeStaticPath(webDistDir, requestPath);
  if (!target || SIBLING_SUFFIXES.some((suffix) => target.endsWith(suffix))) return false;
  return isFile(target) && path.basename(target) !== 'index.html';
}

export function serveRuntimeApp(
  req: IncomingMessage,
  res: ServerResponse,
  webDistDir: string,
  requestPath: string,
  loopbackToken: string | null,
): void {
  const target = safeStaticPath(webDistDir, requestPath);
  if (!target) {
    plain(res, 404, 'not found');
    return;
  }
  if (SIBLING_SUFFIXES.some((suffix) => target.endsWith(suffix)) && isFile(target)) {
    plain(res, 404, 'not found');
    return;
  }
  const filePath = isFile(target) ? target : path.join(webDistDir, 'index.html');
  if (filePath.endsWith('index.html')) serveIndex(req, res, filePath, loopbackToken);
  else serveAsset(req, res, filePath);
}
