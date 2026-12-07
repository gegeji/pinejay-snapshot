import http from 'http';

import type { Chat } from 'chat';

import { log } from '../log.js';

const DEFAULT_PORT = 3000;

const DEFAULT_MAX_BODY_BYTES = 1_048_576;

class PayloadTooLargeError extends Error {}

interface ChatSdkWebhookEntry {
  kind: 'chat-sdk';
  chat: Chat;
  adapterName: string;
}

interface RawWebhookEntry {
  kind: 'raw';
  name: string;
  handler: (req: Request) => Promise<Response>;
}

type WebhookEntry = ChatSdkWebhookEntry | RawWebhookEntry;

interface WebhookRouteState {
  entry: WebhookEntry;
  activeWork: number;
  idleWaiters: Set<() => void>;
}

const routes = new Map<string, WebhookRouteState>();
const retiringRoutes = new Map<string, WebhookRouteState>();
let server: http.Server | null = null;
let serverReadyPromise: Promise<void> | null = null;
let serverClosePromise: Promise<void> | null = null;

function createRouteState(entry: WebhookEntry): WebhookRouteState {
  return { entry, activeWork: 0, idleWaiters: new Set() };
}

function trackRouteWork<T>(route: WebhookRouteState, work: Promise<T>): Promise<T> {
  route.activeWork += 1;
  return work.finally(() => {
    route.activeWork -= 1;
    if (route.activeWork !== 0) return;
    for (const resolve of route.idleWaiters) resolve();
    route.idleWaiters.clear();
  });
}

function waitForRouteIdle(route: WebhookRouteState): Promise<void> {
  if (route.activeWork === 0) return Promise.resolve();
  return new Promise<void>((resolve) => route.idleWaiters.add(resolve));
}

async function toWebRequest(req: http.IncomingMessage, maxBodyBytes: number): Promise<Request> {
  const declaredLength = Number(req.headers['content-length'] || '0');
  if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
    throw new PayloadTooLargeError(`declared content-length ${declaredLength} exceeds ${maxBodyBytes} byte limit`);
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > maxBodyBytes) {
      throw new PayloadTooLargeError(`request body exceeds ${maxBodyBytes} byte limit`);
    }
    chunks.push(buf);
  }
  const body = Buffer.concat(chunks);

  const host = req.headers.host || 'localhost';
  const url = `http://${host}${req.url}`;

  const headers: Record<string, string> = {};
  for (const [key, val] of Object.entries(req.headers)) {
    if (typeof val === 'string') headers[key] = val;
    else if (Array.isArray(val)) headers[key] = val.join(', ');
  }

  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  return new Request(url, {
    method: req.method || 'GET',
    headers,
    body: hasBody ? body : undefined,
  });
}

async function fromWebResponse(webRes: Response, nodeRes: http.ServerResponse): Promise<void> {
  nodeRes.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
  if (webRes.body) {
    const reader = webRes.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        nodeRes.write(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  await endNodeResponse(nodeRes);
}

function endNodeResponse(nodeRes: http.ServerResponse): Promise<void> {
  if (nodeRes.writableFinished) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      nodeRes.off('error', onError);
      nodeRes.off('close', onClose);
      if (error) reject(error);
      else resolve();
    };
    const onError = (err: Error) => {
      finish(err);
    };
    const onClose = () => finish();
    nodeRes.once('error', onError);
    nodeRes.once('close', onClose);
    nodeRes.end(() => {
      finish();
    });
  });
}

export async function registerWebhookAdapter(chat: Chat, adapterName: string): Promise<void> {
  if (routes.has(adapterName) || retiringRoutes.has(adapterName)) {
    throw new Error(`webhook route name already registered: ${adapterName}`);
  }
  const route = createRouteState({ kind: 'chat-sdk', chat, adapterName });
  routes.set(adapterName, route);
  try {
    await ensureServer();
  } catch (err) {
    if (routes.get(adapterName) === route) routes.delete(adapterName);
    throw err;
  }
  log.info('Webhook adapter registered', { adapter: adapterName, path: `/webhook/${adapterName}` });
}

export async function registerRawWebhookRoute(
  name: string,
  handler: (req: Request) => Promise<Response>,
): Promise<void> {
  if (routes.has(name) || retiringRoutes.has(name)) {
    throw new Error(`webhook route name already registered: ${name}`);
  }
  const route = createRouteState({ kind: 'raw', name, handler });
  routes.set(name, route);
  try {
    await ensureServer();
  } catch (err) {
    if (routes.get(name) === route) routes.delete(name);
    throw err;
  }
  log.info('Raw webhook route registered', { route: name, path: `/webhook/${name}` });
}

export async function unregisterWebhookRoute(name: string): Promise<void> {
  let route = routes.get(name);
  if (route) {
    routes.delete(name);
    retiringRoutes.set(name, route);
  } else {
    route = retiringRoutes.get(name);
  }

  if (route) {
    await waitForRouteIdle(route);
    if (retiringRoutes.get(name) === route) retiringRoutes.delete(name);
  }
  await closeServerIfUnused();
}

async function handleMatchedRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  routeName: string,
  route: WebhookRouteState,
  maxBodyBytes: number,
): Promise<void> {
  const entry = route.entry;
  try {
    const webReq = await toWebRequest(req, maxBodyBytes);
    if (entry.kind === 'raw') {
      const webRes = await entry.handler(webReq);
      await fromWebResponse(webRes, res);
      return;
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const webhooks = entry.chat.webhooks as Record<string, (r: Request, opts?: any) => Promise<Response>>;
    const handler = webhooks[entry.adapterName];
    const webRes = await handler(webReq, {
      waitUntil: (p: Promise<unknown>) => {
        const tracked = trackRouteWork(route, Promise.resolve(p));
        void tracked.catch((err) => {
          log.warn('webhook background task failed', { adapter: routeName, url: req.url, err });
        });
      },
    });
    await fromWebResponse(webRes, res);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      log.warn('Webhook request body exceeds size cap — rejecting', {
        route: routeName,
        url: req.url,
        err: err.message,
      });
      res.writeHead(413, { 'Content-Type': 'text/plain' });
      res.write('Payload Too Large');
      await endNodeResponse(res);
      return;
    }
    log.error('Webhook handler error', { adapter: routeName, url: req.url, err });
    if (res.headersSent) {
      await endNodeResponse(res);
    } else {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.write('Internal Server Error');
      await endNodeResponse(res);
    }
  }
}

function createServer(maxBodyBytes: number): http.Server {
  return http.createServer((req, res) => {
    const url = req.url || '/';
    const match = url.match(/^\/webhook\/([^/?]+)/);
    if (!match) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }

    const routeName = match[1];
    const route = routes.get(routeName);
    if (!route) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end(`Unknown adapter: ${routeName}`);
      return;
    }

    const work = trackRouteWork(route, handleMatchedRequest(req, res, routeName, route, maxBodyBytes));
    void work.catch((err) => {
      log.error('Webhook request lifecycle failed', { adapter: routeName, url: req.url, err });
      if (!res.writableEnded) res.destroy(err instanceof Error ? err : undefined);
    });
  });
}

async function ensureServer(): Promise<void> {
  if (serverClosePromise) await serverClosePromise;
  if (server?.listening) return;
  if (serverReadyPromise) return serverReadyPromise;

  const port = parseInt(process.env.WEBHOOK_PORT || String(DEFAULT_PORT), 10);
  const maxBodyBytes = parseInt(process.env.WEBHOOK_MAX_BODY_BYTES || String(DEFAULT_MAX_BODY_BYTES), 10);
  const startingServer = createServer(maxBodyBytes);
  server = startingServer;

  const ready = new Promise<void>((resolve, reject) => {
    const onBindError = (err: Error) => {
      if (server === startingServer) server = null;
      log.error('Webhook server failed to start — webhook routes are unavailable', {
        port,
        adapters: [...routes.keys()],
        err,
      });
      reject(err);
    };
    startingServer.once('error', onBindError);
    startingServer.listen(port, '0.0.0.0', () => {
      startingServer.off('error', onBindError);
      startingServer.on('error', (err) => {
        log.error('Webhook server socket error', { port, err });
      });
      log.info('Webhook server started', { port, adapters: [...routes.keys()] });
      resolve();
    });
  });
  serverReadyPromise = ready;
  try {
    await ready;
  } finally {
    if (serverReadyPromise === ready) serverReadyPromise = null;
  }
}

async function closeServerIfUnused(force = false): Promise<void> {
  if (!force && (routes.size > 0 || retiringRoutes.size > 0)) return;
  if (serverClosePromise) return serverClosePromise;

  if (serverReadyPromise) {
    try {
      await serverReadyPromise;
    } catch {
      return;
    }
    if (!force && (routes.size > 0 || retiringRoutes.size > 0)) return;
  }

  const closingServer = server;
  if (!closingServer) return;
  const closing = new Promise<void>((resolve, reject) => {
    try {
      closingServer.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    } catch (err) {
      reject(err);
    }
  });
  serverClosePromise = closing;
  try {
    await closing;
    if (server === closingServer) server = null;
    log.info('Webhook server stopped');
  } finally {
    if (serverClosePromise === closing) serverClosePromise = null;
  }
}

export async function stopWebhookServer(): Promise<void> {
  const draining = new Set<WebhookRouteState>([...routes.values(), ...retiringRoutes.values()]);
  for (const [name, route] of routes) retiringRoutes.set(name, route);
  routes.clear();
  await Promise.all([...draining].map((route) => waitForRouteIdle(route)));
  retiringRoutes.clear();
  await closeServerIfUnused(true);
}
