import http from 'node:http';
import https from 'node:https';

import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import type { ContainerService, ContainerServiceIdentity } from '../../shared/contracts/host-service.js';
import { getSession } from '../../shared/db/sessions.js';
import { log } from '../../shared/log.js';
import { nmemConfiguredEndpoint } from './container-config.js';
import { NMEM_CONTRIBUTE_TOOLS, NMEM_READ_TOOLS } from './nmem-mcp.js';
import { nmemCapabilityAtLeast, resolveNmemPolicy, type NmemCapability } from './nmem-policy.js';

export const NMEM_OUTLET_PATH_PREFIX = '/nmem';

const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024;

const READ_REST_ROUTES: ReadonlySet<string> = new Set(['GET /agent/feed/events', 'GET /agent/evolves']);

const MCP_PATHS = new Set(['/mcp', '/mcp/']);
const MCP_SESSION_METHODS = new Set(['initialize', 'ping', 'tools/list']);
const READ_TOOLS: ReadonlySet<string> = new Set(NMEM_READ_TOOLS);
const CONTRIBUTE_TOOLS: ReadonlySet<string> = new Set(NMEM_CONTRIBUTE_TOOLS);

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
const CALLER_CREDENTIAL_HEADERS = new Set(['authorization', 'x-nmem-api-key', 'x-api-key', 'cookie']);

export interface NmemOutletDeps {
  readonly settings: HostExtensionSettings;
  readonly resolveBearerIdentity: (bearer: string) => ContainerServiceIdentity | null;
}

export function createNmemContainerService(settings: HostExtensionSettings): ContainerService {
  return {
    name: 'memory outlet',
    pathPrefix: NMEM_OUTLET_PATH_PREFIX,
    urlEnv: 'NMEM_API_URL',
    bearerEnv: 'NMEM_API_KEY',
    matchesAgentGroup: () => nmemConfiguredEndpoint(settings) !== null,
    createHandler: ({ resolveBearerIdentity }) => createNmemOutletHandler({ settings, resolveBearerIdentity }),
  };
}

export function nmemOutletCapability(
  settings: HostExtensionSettings,
  identity: ContainerServiceIdentity,
): NmemCapability | null {
  if (settings.get('NMEM_MCP_ENABLED', { source: 'process' }) === '0') return null;
  const session = getSession(identity.sessionId);
  if (!session || session.agent_group_id !== identity.agentGroupId) return null;
  return resolveNmemPolicy(session).capability;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mcpMessageAllowed(message: unknown, capability: NmemCapability): boolean {
  if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return false;
  const { method } = message;
  if (MCP_SESSION_METHODS.has(method) || method.startsWith('notifications/')) return true;
  if (method !== 'tools/call' || !isRecord(message.params) || typeof message.params.name !== 'string') return false;
  const tool = message.params.name;
  return READ_TOOLS.has(tool) || (CONTRIBUTE_TOOLS.has(tool) && nmemCapabilityAtLeast(capability, 'contribute'));
}

export function nmemMcpBodyAllowed(body: Buffer, capability: NmemCapability): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch (err) {
    if (err instanceof SyntaxError) return false;
    throw err;
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  return messages.length > 0 && messages.every((message) => mcpMessageAllowed(message, capability));
}

function callerCredential(headers: http.IncomingHttpHeaders): string | null {
  const bearer = /^Bearer\s+(.+)$/i.exec(headers.authorization ?? '')?.[1];
  const apiKey = headers['x-nmem-api-key'];
  if (apiKey !== undefined && typeof apiKey !== 'string') return null;
  if (bearer && apiKey && bearer !== apiKey) return null;
  return bearer || apiKey || null;
}

function sendText(req: http.IncomingMessage, res: http.ServerResponse, status: number, body: string): void {
  req.resume();
  res.writeHead(status, { 'content-type': 'text/plain' });
  res.end(body);
}

function readBody(req: http.IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_MCP_BODY_BYTES) {
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function upstreamHeaders(
  incoming: http.IncomingHttpHeaders,
  target: URL,
  apiKey: string | undefined,
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    const lower = name.toLowerCase();
    if (!HOP_BY_HOP_HEADERS.has(lower) && !CALLER_CREDENTIAL_HEADERS.has(lower)) headers[name] = value;
  }
  headers.host = target.host;
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
    headers['x-nmem-api-key'] = apiKey;
  }
  return headers;
}

function responseHeaders(incoming: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (!HOP_BY_HOP_HEADERS.has(name.toLowerCase())) headers[name] = value;
  }
  return headers;
}

function forward(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  target: URL,
  headers: http.OutgoingHttpHeaders,
  body: Buffer | null,
): Promise<void> {
  return new Promise((resolve) => {
    const client = target.protocol === 'https:' ? https : http;
    const upstreamReq = client.request(target, { method: req.method, headers }, (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders(upstreamRes.headers));
      upstreamRes.on('end', resolve);
      upstreamRes.on('error', (err) => {
        log.warn('nmem outlet upstream stream error', { path: target.pathname, err: err.message });
        res.destroy(err);
        resolve();
      });
      upstreamRes.pipe(res);
    });
    upstreamReq.on('error', (err) => {
      if (!res.headersSent) sendText(req, res, 502, `Memory server unreachable: ${err.message}`);
      else res.destroy(err);
      resolve();
    });
    res.on('close', () => {
      if (!res.writableFinished) upstreamReq.destroy();
    });
    if (body) {
      upstreamReq.end(body);
      return;
    }
    req.on('error', (err) => {
      upstreamReq.destroy(err);
      resolve();
    });
    req.pipe(upstreamReq);
  });
}

export function createNmemOutletHandler(deps: NmemOutletDeps): http.RequestListener {
  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const credential = callerCredential(req.headers);
    const identity = credential ? deps.resolveBearerIdentity(credential) : null;
    if (!identity) {
      sendText(req, res, 401, 'Unauthorized');
      return;
    }
    const endpoint = nmemConfiguredEndpoint(deps.settings);
    if (!endpoint) {
      sendText(req, res, 503, 'The memory server is not configured');
      return;
    }
    const capability = nmemOutletCapability(deps.settings, identity);
    if (!capability) {
      sendText(req, res, 403, 'Memory access is off for this session');
      return;
    }

    const incoming = new URL(req.url ?? '/', 'http://credential-proxy.local');
    if (!incoming.pathname.startsWith(`${NMEM_OUTLET_PATH_PREFIX}/`)) {
      sendText(req, res, 404, 'Not found');
      return;
    }
    const suffix = incoming.pathname.slice(NMEM_OUTLET_PATH_PREFIX.length);
    const target = new URL(`${endpoint.url}${suffix}`);
    target.search = incoming.search;
    const headers = upstreamHeaders(req.headers, target, endpoint.apiKey);

    if (MCP_PATHS.has(suffix)) {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        sendText(req, res, 405, 'Only POST is available on the memory MCP endpoint');
        return;
      }
      const body = await readBody(req);
      if (!body) {
        sendText(req, res, 413, 'Memory MCP request is too large');
        return;
      }
      if (!nmemMcpBodyAllowed(body, capability)) {
        sendText(req, res, 403, 'This memory MCP request is not allowed for this session');
        return;
      }
      headers['content-length'] = String(body.length);
      await forward(req, res, target, headers, body);
      return;
    }

    if (!READ_REST_ROUTES.has(`${req.method} ${suffix}`)) {
      sendText(req, res, 403, 'This memory endpoint is not allowed for this session');
      return;
    }
    await forward(req, res, target, headers, null);
  }

  return (req, res) => {
    handle(req, res).catch((err) => {
      log.error('nmem outlet request failed', { err: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent) sendText(req, res, 502, 'Memory outlet failed');
      else res.destroy(err instanceof Error ? err : new Error(String(err)));
    });
  };
}
