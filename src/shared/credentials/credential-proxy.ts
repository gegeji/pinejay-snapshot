import http from 'http';
import https from 'https';

import { aiEgressAgentFor } from './ai-egress.js';
import { CredentialPool, logCredentialTransition } from './credential-health.js';
import { credentialProviders, type CredentialProvider } from './credential-providers.js';
import {
  isSupportedProtocolFamily,
  outletCredentialPool,
  type ApiOutlet,
  type OutletRegistry,
  type ProtocolFamily,
} from '../db/api-routing.js';
import type { ContainerBearerIdentity } from '../types.js';
import { log } from '../log.js';
import { TokenBucket } from '../token-bucket.js';

export type CredentialProviderMap = Record<string, CredentialProvider>;

export interface CredentialProxyLocalHandler {
  pathPrefix: string;
  handler: http.RequestListener;
}

export interface CredentialProxyOptions {
  outletRegistry?: OutletRegistry;
  getRegistry?: () => OutletRegistry;
  getConfiguration?: () => { registry: OutletRegistry; env: NodeJS.ProcessEnv };
  providers?: CredentialProviderMap;
  localHandlers?: CredentialProxyLocalHandler[];
  env?: NodeJS.ProcessEnv;
  resolveBearerIdentity?: (bearer: string) => ContainerBearerIdentity | null;
  onBearerActivity?: (bearer: string) => void;
  aiEgressProxy?: string;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

interface RuntimeRegistry {
  registry: OutletRegistry;
  buckets: Map<string, TokenBucket>;
  credentialPools: Map<string, CredentialPool>;
  aiEgressProxy?: string;
}

function sameEnvVarOrder(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((value, i) => value === b[i]);
}

function legacyProvidersToRegistry(providers: CredentialProviderMap): OutletRegistry {
  const outlets = new Map<string, ApiOutlet>();
  for (const [id, provider] of Object.entries(providers)) {
    const protocolFamily: ProtocolFamily = provider.auth.type === 'bearer' ? 'openai' : 'anthropic';
    outlets.set(id, {
      id,
      upstream: provider.upstream,
      authEnvVar: provider.auth.envVar,
      protocolFamily,
      upstreamAuth: provider.auth.type === 'bearer' ? 'bearer' : 'protocol-default',
      rpmLimit: null,
      fallbackOutletId: null,
    });
  }
  return { outlets };
}

function buildRuntime(
  registry: OutletRegistry,
  env: NodeJS.ProcessEnv,
  previous?: RuntimeRegistry,
  previousEnv?: NodeJS.ProcessEnv,
): RuntimeRegistry {
  const buckets = new Map<string, TokenBucket>();
  const credentialPools = new Map<string, CredentialPool>();
  for (const outlet of registry.outlets.values()) {
    if (outlet.rpmLimit != null) {
      const old = previous?.registry.outlets.get(outlet.id);
      const oldBucket = previous?.buckets.get(outlet.id);
      if (old && oldBucket && old.rpmLimit === outlet.rpmLimit) {
        buckets.set(outlet.id, oldBucket);
      } else {
        buckets.set(outlet.id, new TokenBucket(outlet.rpmLimit));
      }
    }

    const declared = outletCredentialPool(outlet);
    const configured = declared.filter((key) => Boolean(env[key]));
    const envVars = configured.length ? configured : declared;
    const oldPool = previous?.credentialPools.get(outlet.id);
    credentialPools.set(
      outlet.id,
      oldPool &&
        sameEnvVarOrder(oldPool.envVars, envVars) &&
        previous?.registry.outlets.get(outlet.id)?.upstream === outlet.upstream &&
        envVars.every((key) => previousEnv?.[key] === env[key])
        ? oldPool
        : new CredentialPool(envVars),
    );
  }
  return { registry, buckets, credentialPools };
}

export function createCredentialProxyHandler(options: CredentialProxyOptions = {}): http.RequestListener {
  const initialConfiguration = options.getConfiguration?.();
  let env = initialConfiguration?.env ?? options.env ?? process.env;
  const localHandlers = options.localHandlers ?? [];

  const initialRegistry: OutletRegistry =
    initialConfiguration?.registry ??
    options.outletRegistry ??
    options.getRegistry?.() ??
    legacyProvidersToRegistry(options.providers ?? credentialProviders);

  let runtime: RuntimeRegistry = { ...buildRuntime(initialRegistry, env), aiEgressProxy: options.aiEgressProxy };

  return (req, res) => {
    let localHandler: CredentialProxyLocalHandler | undefined;
    try {
      localHandler = findLocalHandler(req.url ?? '/', localHandlers);
    } catch (err) {
      log.warn('Credential proxy rejected malformed local route URL', { err });
      sendText(res, 400, 'Malformed request URL');
      return;
    }
    if (localHandler) {
      localHandler.handler(req, res);
      return;
    }

    const configuration = options.getConfiguration?.();
    const nextRegistry = configuration?.registry ?? options.getRegistry?.() ?? runtime.registry;
    const nextEnv = configuration?.env ?? env;
    if (nextRegistry !== runtime.registry || nextEnv !== env) {
      runtime = { ...buildRuntime(nextRegistry, nextEnv, runtime, env), aiEgressProxy: options.aiEgressProxy };
      env = nextEnv;
    }
    handleRequest(req, res, runtime, env, options.resolveBearerIdentity, options.onBearerActivity).catch((err) => {
      log.error('Credential proxy request failed', { err });
      if (!res.headersSent) {
        sendText(res, 502, `Upstream connection failed: ${err instanceof Error ? err.message : String(err)}`);
      } else {
        res.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };
}

function findLocalHandler(
  url: string,
  handlers: CredentialProxyLocalHandler[],
): CredentialProxyLocalHandler | undefined {
  if (handlers.length === 0) return undefined;
  const incomingUrl = new URL(url, 'http://credential-proxy.local');
  return handlers.find((entry) => pathMatchesPrefix(incomingUrl.pathname, entry.pathPrefix));
}

function pathMatchesPrefix(pathname: string, pathPrefix: string): boolean {
  const prefix = pathPrefix.endsWith('/') && pathPrefix.length > 1 ? pathPrefix.slice(0, -1) : pathPrefix;
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function extractBearer(headers: http.IncomingHttpHeaders): string | null {
  const xApiKey = headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.length > 0) {
    return xApiKey;
  }
  const auth = headers['authorization'];
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth);
    if (match) return match[1];
  }
  return null;
}

export async function startCredentialProxy(
  port: number,
  host: string,
  options: CredentialProxyOptions = {},
): Promise<http.Server> {
  const server = http.createServer(createCredentialProxyHandler(options));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  log.info('Credential proxy started', { port, host });
  return server;
}

interface ChosenOutlet {
  outlet: ApiOutlet;
  credentialEnvVar: string;
}

function chooseOutlet(runtime: RuntimeRegistry, startId: string): ChosenOutlet | null {
  const seen = new Set<string>();
  let current = runtime.registry.outlets.get(startId);
  if (!current) return null;
  const startFamily = current.protocolFamily;

  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    const credentialEnvVar = runtime.credentialPools.get(current.id)?.selectAvailable() ?? null;
    if (credentialEnvVar) {
      const bucket = runtime.buckets.get(current.id);
      if (!bucket || bucket.consume()) {
        return { outlet: current, credentialEnvVar };
      }
    }
    if (!current.fallbackOutletId) return null;
    const next = runtime.registry.outlets.get(current.fallbackOutletId);
    if (!next) {
      log.warn('Fallback outlet id not found in registry', {
        outletId: current.id,
        fallbackOutletId: current.fallbackOutletId,
      });
      return null;
    }
    if (next.protocolFamily !== startFamily) {
      log.warn('Cross-family fallback skipped', {
        outletId: current.id,
        fallbackOutletId: next.id,
        from: startFamily,
        to: next.protocolFamily,
      });
      return null;
    }
    current = next;
  }
  return null;
}

async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  runtime: RuntimeRegistry,
  env: NodeJS.ProcessEnv,
  resolveBearerIdentity?: (bearer: string) => ContainerBearerIdentity | null,
  onBearerActivity?: (bearer: string) => void,
): Promise<void> {
  const bearer = extractBearer(req.headers);
  if (resolveBearerIdentity) {
    if (!bearer || !resolveBearerIdentity(bearer)) {
      sendText(res, 401, 'Unauthorized');
      return;
    }
  }

  const incomingUrl = new URL(req.url ?? '/', 'http://credential-proxy.local');
  const segments = incomingUrl.pathname.split('/').filter(Boolean);
  const requestedId = segments[0] ? decodeURIComponent(segments[0]) : '';

  const requestedOutlet = runtime.registry.outlets.get(requestedId);
  if (!requestedOutlet) {
    sendText(res, 404, `Unknown provider '${requestedId}'`);
    return;
  }
  if (!isSupportedProtocolFamily(requestedOutlet.protocolFamily)) {
    sendText(
      res,
      501,
      `Provider '${requestedId}' uses protocol family '${requestedOutlet.protocolFamily}', which is not supported`,
    );
    return;
  }

  const chosen = chooseOutlet(runtime, requestedId);
  if (!chosen) {
    sendText(res, 429, `All outlets exhausted starting at '${requestedId}'`);
    return;
  }

  const credential = env[chosen.credentialEnvVar];
  if (!credential) {
    sendText(res, 500, `Credential not configured for provider '${chosen.outlet.id}'`);
    return;
  }

  const upstreamUrl = buildUpstreamUrl(chosen.outlet.upstream, `/${segments.slice(1).join('/')}`, incomingUrl.search);
  const headers = buildUpstreamHeaders(req.headers, upstreamUrl, chosen.outlet, credential);
  await forwardRequest(
    req,
    res,
    upstreamUrl,
    headers,
    chosen.outlet,
    chosen.credentialEnvVar,
    runtime,
    bearer && onBearerActivity ? () => onBearerActivity(bearer) : undefined,
  );
}

function buildUpstreamUrl(upstream: string, requestPath: string, search: string): URL {
  const url = new URL(upstream);
  url.pathname = joinPath(url.pathname, requestPath);
  url.search = search;
  return url;
}

function joinPath(base: string, next: string): string {
  const left = base.endsWith('/') ? base.slice(0, -1) : base;
  const right = next.startsWith('/') ? next : `/${next}`;
  if (!left || left === '/') return right;
  return `${left}${right}`;
}

function buildUpstreamHeaders(
  incomingHeaders: http.IncomingHttpHeaders,
  upstreamUrl: URL,
  outlet: ApiOutlet,
  credential: string,
): http.OutgoingHttpHeaders {
  const headers = filterResponseHeaders(incomingHeaders);
  headers.host = upstreamUrl.host;
  if (outlet.upstreamAuth === 'bearer') {
    headers['authorization'] = `Bearer ${credential}`;
    delete headers['x-api-key'];
    delete headers['x-goog-api-key'];
    return headers;
  }

  switch (outlet.protocolFamily) {
    case 'anthropic':
      headers['x-api-key'] = credential;
      delete headers['authorization'];
      delete headers['x-goog-api-key'];
      break;
    case 'openai':
      headers['authorization'] = `Bearer ${credential}`;
      delete headers['x-api-key'];
      delete headers['x-goog-api-key'];
      break;
  }
  return headers;
}

const AUTH_BODY_SNIFF_CAP_BYTES = 4096;

function forwardRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  upstreamUrl: URL,
  headers: http.OutgoingHttpHeaders,
  outlet: ApiOutlet,
  credentialEnvVar: string,
  runtime: RuntimeRegistry,
  onActivity?: () => void,
): Promise<void> {
  return new Promise((resolve) => {
    const client = upstreamUrl.protocol === 'https:' ? https : http;
    const upstreamReq = client.request(
      upstreamUrl,
      {
        method: req.method,
        headers,
        agent: aiEgressAgentFor(upstreamUrl, runtime.aiEgressProxy),
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode ?? 502;
        const pool = runtime.credentialPools.get(outlet.id);
        if (status === 429) {
          runtime.buckets.get(outlet.id)?.drain();
          log.warn('credential-proxy: upstream 429, draining bucket', {
            outletId: outlet.id,
            path: req.url,
            method: req.method,
          });
          logCredentialTransition(
            outlet.id,
            pool?.recordFailure(credentialEnvVar, 429, { retryAfterHeader: upstreamRes.headers['retry-after'] }) ??
              null,
          );
        }
        res.writeHead(status, filterResponseHeaders(upstreamRes.headers));
        let bytesIn = 0;
        let chunks = 0;
        let authSniff: Buffer | null = status === 401 ? Buffer.alloc(0) : null;
        upstreamRes.on('data', (buf: Buffer) => {
          onActivity?.();
          bytesIn += buf.length;
          chunks += 1;
          if (authSniff && authSniff.length < AUTH_BODY_SNIFF_CAP_BYTES) {
            const room = AUTH_BODY_SNIFF_CAP_BYTES - authSniff.length;
            authSniff = Buffer.concat([authSniff, buf.subarray(0, room)]);
          }
        });
        upstreamRes.on('end', () => {
          if (status === 401) {
            logCredentialTransition(
              outlet.id,
              pool?.recordFailure(credentialEnvVar, 401, { bodySample: authSniff?.toString('utf8') }) ?? null,
            );
          }
          log.info('credential-proxy: upstream stream ended', {
            outletId: outlet.id,
            path: req.url,
            status,
            bytesIn,
            chunks,
          });
          resolve();
        });
        upstreamRes.on('close', () => {
          if (!upstreamRes.complete) {
            log.warn('credential-proxy: upstream socket closed before end', {
              outletId: outlet.id,
              path: req.url,
              status,
              bytesIn,
              chunks,
            });
          }
        });
        upstreamRes.on('error', (err) => {
          log.error('credential-proxy: upstream stream error', {
            outletId: outlet.id,
            path: req.url,
            err: err.message,
            bytesIn,
            chunks,
          });
          res.destroy(err);
          resolve();
        });
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on('error', (err) => {
      if (!res.headersSent) {
        sendText(res, 502, `Upstream connection failed: ${err.message}`);
      } else {
        res.destroy(err);
      }
      resolve();
    });

    req.on('error', (err) => {
      upstreamReq.destroy(err);
      resolve();
    });

    req.pipe(upstreamReq);
  });
}

export function filterResponseHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const filtered: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
      filtered[key] = value;
    }
  }
  return filtered;
}

function sendText(res: http.ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/plain' });
  res.end(body);
}
