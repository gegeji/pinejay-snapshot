import fs from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type Database from 'better-sqlite3';
import { handleWidgetRequest, publishedWidgetPng } from './routes.js';
import type { WidgetRouteContext } from './routes.js';
import { getWidget, reapStaleStreamingWidgets } from './db.js';
import { STALE_STREAMING_WIDGET_TTL_MS } from './constants.js';
import { subscribeWidgetState, publishWidgetState } from './state-hub.js';
import { HeadlessRenderer } from '../../shared/headless-render/renderer.js';
import { IFRAME_MAX_WIDTH, WIDGET_VIEWPORT_WIDTH } from './constants.js';
import { WidgetPngCache } from './png-cache.js';
import { log } from '../../shared/log.js';
import { verifyMapMarkers } from './map-marker-verifier.js';
import { resolveOsmRouteGeometry, verifyMapRoutes } from './map-route-verifier.js';
import { getWidgetJavascriptAsset } from './widget-assets.js';
import { resolveWidgetFontAsset } from './font-library.js';
import { WidgetReviewRequests, type RunReviewer } from './review-requests.js';
import type { ModelIdentity } from './reviewer.js';

const SSE_HEARTBEAT_MS = 25_000;
const STATE_STREAM_RE = /^\/api\/widgets\/(widget_[0-9a-f]{32})\/state-stream$/;

export interface WidgetServer {
  url: string;
  handle: http.RequestListener;
  publishedPng: WidgetRequestHandler['publishedPng'];
  maintain: () => Promise<void>;
  closeStreams: () => void;
  close: () => Promise<void>;
}
export interface StartWidgetServerOptions {
  host: string;
  port: number;
  db: Database.Database;
  dashboardSecret: string | undefined;
  mapboxPublicToken?: string;
  amapApiKey?: string;
  routeWidgetPrompt?: WidgetRouteContext['routeWidgetPrompt'];
  getWidgetPromptStatus?: WidgetRouteContext['getWidgetPromptStatus'];
  rasterizer?: Pick<HeadlessRenderer, 'rasterize' | 'shutdown'>;
  chromiumPath?: string;
  pngCacheDir?: string;
  fontRoot?: string;
  viewerUrlBase?: string;
  onWidgetsChanged?: () => void;
  disableVisualReviewForTests?: boolean;
  writeAuth?: (authorization: string | undefined) => boolean;
  callerSession?: (authorization: string | undefined) => string | null;
  reviewerBaseUrl?: string;
  reviewerEnv?: () => Record<string, string | undefined>;
  codexReviewerBaseUrl?: string;
  reviewerEgressProxy?: () => string | undefined;
  resolveReviewAuthor?: (bearer: string | undefined) => ModelIdentity | null;
  runReviewer?: RunReviewer;
}

// Handle GET /api/widgets/<id>/state-stream as a long-lived SSE connection.
// This can't go through handleWidgetRequest (which returns a single buffered
// WidgetResponse) — SSE keeps the socket open and writes frames as state
// publishes arrive. Returns true if it handled the request. Capability-gated by
// the 128-bit id (same model as the other browser-reachable widget endpoints).
// `openStreams` lets close() end every live SSE response before awaiting
// server.close() — an open EventSource is a permanently in-flight request, and
// since Node 19 server.close() only reaps idle sockets, so it never resolves
// on its own while a widget tab is open (host shutdown hangs to the SIGKILL
// grace period).
function handleStateStream(
  db: Database.Database,
  req: IncomingMessage,
  res: ServerResponse,
  openStreams: Set<ServerResponse>,
): boolean {
  const url = req.url ?? '/';
  const pathname = new URL(url, 'http://localhost').pathname;
  const m = pathname.match(STATE_STREAM_RE);
  if (!m || (req.method ?? 'GET') !== 'GET') return false;

  const widgetId = m[1];
  const w = getWidget(db, widgetId);
  if (!w || w.deletedAt != null) {
    res.writeHead(w?.deletedAt != null ? 410 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: w ? 'DELETED' : 'NOT_FOUND', message: 'widget not found' } }));
    return true;
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  });
  res.write('retry: 3000\n\n');

  const unsubscribe = subscribeWidgetState(widgetId, (push) => {
    res.write(`data: ${JSON.stringify(push)}\n\n`);
  });
  const heartbeat = setInterval(() => res.write(': ping\n\n'), SSE_HEARTBEAT_MS);
  openStreams.add(res);

  const cleanup = () => {
    clearInterval(heartbeat);
    unsubscribe();
    openStreams.delete(res);
  };
  req.on('close', cleanup);
  res.on('error', cleanup);
  return true;
}

function readBody(
  req: IncomingMessage,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; message: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      // Hard cap: 1 MiB. Prevents a malformed widget payload from OOM-ing the
      // host. Same threshold as runtime-board's readJsonBody.
      //
      // Do NOT call req.destroy() here — that causes an ECONNRESET on the
      // client side before the response headers can be sent, turning a clean
      // 413 into a fetch() exception. Instead set a flag, drain remaining
      // chunks without buffering them, and let the 'end' event send the error
      // response normally.
      if (size > 1_048_576) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        resolve({ ok: false, status: 413, message: 'body too large' });
        return;
      }
      if (chunks.length === 0) {
        resolve({ ok: true, value: undefined });
        return;
      }
      try {
        resolve({ ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      } catch {
        resolve({ ok: false, status: 400, message: 'invalid JSON body' });
      }
    });
    req.on('error', () => resolve({ ok: false, status: 400, message: 'body read error' }));
  });
}

export interface WidgetRequestHandler {
  handle: http.RequestListener;
  publishedPng: (widgetId: string, publicationId?: string) => Promise<Response>;
  maintain: () => Promise<void>;
  closeStreams: () => void;
  close: () => Promise<void>;
}

async function serveFontAsset(fontRoot: string | undefined, pathname: string, res: ServerResponse): Promise<boolean> {
  if (!fontRoot) return false;
  const file = resolveWidgetFontAsset(fontRoot, pathname);
  if (!file) return false;
  let body: Buffer;
  try {
    body = await fs.readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('font asset not found');
    return true;
  }
  res.writeHead(200, {
    'content-type': file.endsWith('.css') ? 'text/css; charset=utf-8' : 'font/woff2',
    'cache-control': 'public, max-age=31536000, immutable',
    'access-control-allow-origin': '*',
    'content-length': String(body.length),
  });
  res.end(body);
  return true;
}

export function createWidgetRequestHandler(
  opts: Omit<StartWidgetServerOptions, 'host' | 'port'> & { publicUrlBase: () => string },
): WidgetRequestHandler {
  const rasterizer =
    opts.rasterizer ??
    new HeadlessRenderer({
      chromiumPath: opts.chromiumPath,
      viewportWidth: WIDGET_VIEWPORT_WIDTH,
      maxWidth: IFRAME_MAX_WIDTH,
    });
  const noopRoutePrompt: WidgetRouteContext['routeWidgetPrompt'] = async () => false;
  const idlePromptStatus: WidgetRouteContext['getWidgetPromptStatus'] = async () => ({
    status: 'idle',
    requestedAt: null,
  });
  const promptAdmissions = new Set<string>();
  const openStateStreams = new Set<ServerResponse>();

  const pngCache = opts.pngCacheDir ? new WidgetPngCache(opts.pngCacheDir) : undefined;
  const maintain = async (): Promise<void> => {
    try {
      const { reapedIds } = reapStaleStreamingWidgets(opts.db, STALE_STREAMING_WIDGET_TTL_MS);
      if (reapedIds.length > 0) {
        log.info('widget stale drafts reaped', { count: reapedIds.length, ids: reapedIds });
        opts.onWidgetsChanged?.();
      }
    } catch (e) {
      log.warn('widget stale-draft sweep failed', { err: (e as Error).message });
    }
    if (!pngCache) return;
    try {
      const { removed, kept } = await pngCache.prune(opts.db);
      if (removed > 0) log.info('widget png cache pruned', { removed, kept });
    } catch (e) {
      log.warn('widget png cache prune failed', { err: (e as Error).message });
    }
  };
  const closeStreams = () => {
    for (const res of openStateStreams) res.end();
  };
  const reviewRequests = new WidgetReviewRequests({
    reviewerBaseUrl: opts.reviewerBaseUrl,
    reviewerEnv: opts.reviewerEnv,
    codexReviewerBaseUrl: opts.codexReviewerBaseUrl,
    egressProxy: opts.reviewerEgressProxy,
    resolveAuthor: opts.resolveReviewAuthor,
    runReviewer: opts.runReviewer,
  });

  const routeContext = (loopbackToken: string | undefined): WidgetRouteContext => ({
    db: opts.db,
    dashboardSecret: opts.dashboardSecret,
    mapboxPublicToken: opts.mapboxPublicToken,
    publicUrlBase: opts.publicUrlBase(),
    viewerUrlBase: opts.viewerUrlBase,
    loopbackToken,
    logSendPrompt: (id, text) => log.info('widget send-prompt', { widgetId: id, textLen: text.length }),
    rasterize: (url) => rasterizer.rasterize(url),
    pngCache,
    routeWidgetPrompt: opts.routeWidgetPrompt ?? noopRoutePrompt,
    getWidgetPromptStatus: opts.getWidgetPromptStatus ?? idlePromptStatus,
    acquirePromptAdmission: (id) => {
      if (promptAdmissions.has(id)) return false;
      promptAdmissions.add(id);
      return true;
    },
    releasePromptAdmission: (id) => promptAdmissions.delete(id),
    onWidgetsChanged: opts.onWidgetsChanged,
    writeAuth: opts.writeAuth,
    callerSession: opts.callerSession,
    requireVisualReview: !opts.disableVisualReviewForTests,
    reviewRequests,
    verifyMapMarkers: (claims) => verifyMapMarkers(claims, { amapApiKey: opts.amapApiKey }),
    resolveOsmRoute: (sourceId, simplifyToleranceM) => resolveOsmRouteGeometry(sourceId, { simplifyToleranceM }),
    verifyMapRoutes: (claims) => verifyMapRoutes(claims),
    onStateChanged: (id, state, version) => publishWidgetState(id, { state, version }),
  });

  const publishedPng = async (widgetId: string, publicationId?: string): Promise<Response> => {
    const query = new URLSearchParams(publicationId ? { publication: publicationId } : {});
    const r = await publishedWidgetPng(routeContext(undefined), widgetId, query);
    const body = Buffer.isBuffer(r.body) ? new Uint8Array(r.body) : JSON.stringify(r.body);
    return new Response(body, { status: r.status, headers: { 'content-type': r.contentType } });
  };

  const handle: http.RequestListener = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      if ((req.method ?? 'GET') === 'GET' && (await serveFontAsset(opts.fontRoot, pathname, res))) return;
      const widgetAsset = (req.method ?? 'GET') === 'GET' ? getWidgetJavascriptAsset(pathname) : undefined;
      if (widgetAsset) {
        res.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'public, max-age=31536000, immutable',
          'content-length': String(widgetAsset.length),
        });
        res.end(widgetAsset);
        return;
      }

      if (handleStateStream(opts.db, req, res, openStateStreams)) return;

      const needsBody = ['POST', 'PATCH', 'PUT'].includes(req.method ?? '');
      let body: unknown = undefined;
      if (needsBody) {
        const result = await readBody(req);
        if (!result.ok) {
          res.writeHead(result.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'BAD_REQUEST', message: result.message } }));
          return;
        }
        body = result.value;
      }

      const r = await handleWidgetRequest(
        routeContext(
          typeof req.headers['x-nanoclaw-loopback-token'] === 'string'
            ? req.headers['x-nanoclaw-loopback-token']
            : undefined,
        ),
        {
          method: req.method ?? 'GET',
          url: req.url ?? '/',
          body,
          authorization: req.headers.authorization,
        },
      );

      res.writeHead(r.status, {
        'content-type': r.contentType,
        'cache-control': 'no-store',
        ...r.headers,
      });
      if (Buffer.isBuffer(r.body)) {
        res.end(r.body);
      } else if (typeof r.body === 'string') {
        res.end(r.body);
      } else {
        res.end(JSON.stringify(r.body));
      }
    } catch (e) {
      log.error('widget server unhandled', { err: (e as Error).message });
      try {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'INTERNAL', message: 'server error' } }));
      } catch {}
    }
  };
  return {
    handle,
    publishedPng,
    maintain,
    closeStreams,
    close: async () => {
      closeStreams();
      reviewRequests.close();
      await rasterizer.shutdown();
    },
  };
}

export async function startWidgetServer(opts: StartWidgetServerOptions): Promise<WidgetServer> {
  const advertised = opts.host === '0.0.0.0' ? '127.0.0.1' : opts.host;
  let server: http.Server;
  const widget = createWidgetRequestHandler({
    ...opts,
    publicUrlBase: () => {
      const address = server.address() as { port: number };
      return `http://${advertised}:${address.port}`;
    },
  });
  server = http.createServer(widget.handle);

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.port, opts.host, () => {
        server.off('error', reject);
        server.on('error', (err) => {
          log.error('widget server post-listen error', {
            err: err instanceof Error ? err.message : String(err),
            code: (err as NodeJS.ErrnoException).code,
          });
        });
        server.on('clientError', (err, socket) => {
          log.warn('widget clientError', { err: err instanceof Error ? err.message : String(err) });
          if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
          else socket.destroy();
        });
        resolve();
      });
    });
  } catch (startupError) {
    const cleanup = await Promise.allSettled([
      ...(server.listening
        ? [new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))]
        : []),
      widget.close(),
    ]);
    const cleanupFailures = cleanup.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (cleanupFailures.length > 0) {
      throw new AggregateError(
        [startupError, ...cleanupFailures.map((failure) => failure.reason)],
        'Widget server failed to start and release partial resources',
        { cause: startupError },
      );
    }
    throw startupError;
  }

  const addr = server.address() as { address: string; port: number };
  return {
    url: `http://${advertised}:${addr.port}`,
    handle: widget.handle,
    publishedPng: widget.publishedPng,
    maintain: widget.maintain,
    closeStreams: widget.closeStreams,
    close: async () => {
      const stopped = await Promise.allSettled([
        widget.close(),
        new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
      ]);
      const failures = stopped.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failures.length > 0) {
        throw new AggregateError(
          failures.map((failure) => failure.reason),
          'Widget server failed to close cleanly',
        );
      }
    },
  };
}
