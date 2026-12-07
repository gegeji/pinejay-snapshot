import http from 'http';

import { apply as chronicleRead } from '../host/chronicle-reader.js';
import { applyContainerRead, type ChronicleClaimWriter } from '../host/fragment-claim-read.js';
import { recordChronicleAccessDenied } from '../host/access-denied.js';
import { authorizeContainerRead } from '../db/access-policy.js';
import type { ChronicleQueryResult } from '../db/types.js';
import type { ResolveBearerIdentity } from './agent-write-route.js';
import { statusForResult } from './read-routes.js';

export type ChronicleAgentReader = (input: { op: string; argv: string[] }) => ChronicleQueryResult;
export const CHRONICLE_QUERY_PATH = '/chronicle/query';

interface ParsedQuery {
  ok: true;
  value: { op: string; argv: string[] };
}
interface ParseFail {
  ok: false;
  reason: string;
}

function parseBody(raw: unknown): ParsedQuery | ParseFail {
  if (raw === null || typeof raw !== 'object') return { ok: false, reason: 'body-not-object' };
  const obj = raw as Record<string, unknown>;
  if (typeof obj.op !== 'string' || obj.op.length === 0) return { ok: false, reason: 'missing-op' };
  const argv = obj.argv === undefined ? [] : obj.argv;
  if (!Array.isArray(argv) || !argv.every((a) => typeof a === 'string')) {
    return { ok: false, reason: 'argv-must-be-string-array' };
  }
  return { ok: true, value: { op: obj.op, argv: argv as string[] } };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function endJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function extractBearer(req: http.IncomingMessage): string | null {
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim() || null;
  const xApiKey = req.headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.length > 0) return xApiKey;
  return null;
}

export interface ChronicleAgentQueryHandlerDeps {
  resolveBearerIdentity: ResolveBearerIdentity;
  reader?: ChronicleAgentReader;
  claimWriter?: ChronicleClaimWriter;
}

export function createChronicleAgentQueryHandler(deps: ChronicleAgentQueryHandlerDeps): http.RequestListener {
  const reader = deps.reader ?? chronicleRead;
  return (req, res) => {
    handle(req, res, deps.resolveBearerIdentity, reader, deps.claimWriter).catch((err) => {
      try {
        endJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: 'CHRONICLE_QUERY_INTERNAL',
        });
      } catch {}
    });
  };
}

async function handle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  resolveBearerIdentity: ResolveBearerIdentity,
  reader: ChronicleAgentReader,
  claimWriter?: ChronicleClaimWriter,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (req.method !== 'POST' || url.pathname !== CHRONICLE_QUERY_PATH) {
    endJson(res, 404, { ok: false, error: 'not-found', code: 'CHRONICLE_QUERY_BAD_ROUTE' });
    return;
  }
  const bearer = extractBearer(req);
  const identity = bearer ? resolveBearerIdentity(bearer) : null;
  if (!identity) {
    endJson(res, 401, { ok: false, error: 'unauthorized', code: 'CHRONICLE_QUERY_UNAUTHORIZED' });
    return;
  }
  const raw = await readBody(req);
  let parsedRaw: unknown;
  try {
    parsedRaw = raw.length === 0 ? null : JSON.parse(raw);
  } catch (err) {
    endJson(res, 400, {
      ok: false,
      error: `body-json-parse: ${err instanceof Error ? err.message : String(err)}`,
      code: 'CHRONICLE_QUERY_BAD_BODY',
    });
    return;
  }
  const parsed = parseBody(parsedRaw);
  if (!parsed.ok) {
    endJson(res, 400, { ok: false, error: parsed.reason, code: 'CHRONICLE_QUERY_BAD_BODY' });
    return;
  }
  const decision = authorizeContainerRead({
    ...parsed.value,
    agentGroupId: identity.agentGroupId,
  });
  if (!decision.ok) {
    recordChronicleAccessDenied({
      agentGroupId: identity.agentGroupId,
      sessionId: identity.sessionId,
      route: 'bridge-query',
      op: parsed.value.op,
      reason: decision.reason,
    });
    endJson(res, 403, { ok: false, error: decision.reason, code: 'CHRONICLE_QUERY_FORBIDDEN' });
    return;
  }
  const result = await applyContainerRead(
    { ...parsed.value, agentGroupId: identity.agentGroupId, sessionId: identity.sessionId },
    { reader, claimWriter },
  );
  endJson(res, statusForResult(result), result);
}
