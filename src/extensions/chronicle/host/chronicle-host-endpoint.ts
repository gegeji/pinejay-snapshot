import http from 'http';

import { apply as chronicleApply } from '../chronicle-writer.js';
import { apply as chronicleRead } from './chronicle-reader.js';
import { log } from '../../../shared/log.js';

export const READ_ONLY_ACTORS = new Set<string>(['chronicle_web_agent']);

const DEFAULT_PORT = 9877;
const BIND_HOST = '127.0.0.1';

export interface ChronicleEnqueueBody {
  op: string;
  argv: string[];
  actor: string;
}

export interface ChronicleQueryRequestBody {
  op: string;
  argv: string[];
}

function parseOpArgv(raw: unknown): { ok: true; op: string; argv: string[] } | { ok: false; reason: string } {
  if (raw === null || typeof raw !== 'object') {
    return { ok: false, reason: 'body-not-object' };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.op !== 'string' || obj.op.length === 0) {
    return { ok: false, reason: 'missing-op' };
  }
  if (!Array.isArray(obj.argv)) {
    return { ok: false, reason: 'missing-argv' };
  }
  if (!obj.argv.every((a) => typeof a === 'string')) {
    return { ok: false, reason: 'argv-non-string-element' };
  }
  return { ok: true, op: obj.op, argv: obj.argv as string[] };
}

export function parseEnqueueBody(
  raw: unknown,
): { ok: true; value: ChronicleEnqueueBody } | { ok: false; reason: string } {
  const base = parseOpArgv(raw);
  if (!base.ok) return base;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.actor !== 'string' || obj.actor.length === 0) {
    return { ok: false, reason: 'missing-actor' };
  }
  return { ok: true, value: { op: base.op, argv: base.argv, actor: obj.actor } };
}

export function parseQueryBody(
  raw: unknown,
): { ok: true; value: ChronicleQueryRequestBody } | { ok: false; reason: string } {
  const base = parseOpArgv(raw);
  if (!base.ok) return base;
  return { ok: true, value: { op: base.op, argv: base.argv } };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload).toString(),
  });
  res.end(payload);
}

export interface RehearsalTriggerDeps {
  rehearsal: () => boolean;
  checkTick: () => Promise<unknown>;
}

const NO_TRIGGER: RehearsalTriggerDeps = {
  rehearsal: () => false,
  checkTick: async () => null,
};

export function createChronicleHostHandler(deps: RehearsalTriggerDeps = NO_TRIGGER): http.RequestListener {
  return (req, res) => {
    handleRequest(req, res, deps).catch((err) => {
      log.error('chronicle-host-endpoint request failed', { err });
      if (!res.headersSent) {
        sendJson(res, 500, {
          ok: false,
          error: `handler-crashed: ${err instanceof Error ? err.message : String(err)}`,
        });
      } else {
        res.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };
}

async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: RehearsalTriggerDeps,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
    return;
  }

  const url = new URL(req.url ?? '/', 'http://chronicle-host.local');
  const raw = await readBody(req);

  let parsedRaw: unknown;
  try {
    parsedRaw = raw.length === 0 ? null : JSON.parse(raw);
  } catch (err) {
    sendJson(res, 400, {
      ok: false,
      error: `body-json-parse: ${err instanceof Error ? err.message : String(err)}`,
    });
    return;
  }

  if (url.pathname === '/rehearsal/check-tick') {
    if (!deps.rehearsal()) {
      sendJson(res, 404, { ok: false, error: 'not-found' });
      return;
    }
    sendJson(res, 200, { ok: true, summary: await deps.checkTick() });
    return;
  }

  if (url.pathname === '/enqueue') {
    const parsed = parseEnqueueBody(parsedRaw);
    if (!parsed.ok) {
      sendJson(res, 400, { ok: false, error: parsed.reason });
      return;
    }
    if (READ_ONLY_ACTORS.has(parsed.value.actor)) {
      log.warn('chronicle write rejected: read-only actor', { actor: parsed.value.actor, op: parsed.value.op });
      sendJson(res, 403, { ok: false, error: `actor '${parsed.value.actor}' is read-only` });
      return;
    }
    const result = await chronicleApply(parsed.value);
    const status = statusFor(result);
    sendJson(res, status, result);
    return;
  }

  if (url.pathname === '/query') {
    const parsed = parseQueryBody(parsedRaw);
    if (!parsed.ok) {
      sendJson(res, 400, { ok: false, error: parsed.reason });
      return;
    }
    const result = chronicleRead(parsed.value);
    const status = statusFor(result);
    sendJson(res, status, result);
    return;
  }

  sendJson(res, 404, { ok: false, error: 'not-found' });
}

function statusFor(result: { ok: boolean; code?: string }): number {
  return result.ok ? 200 : result.code === 'UNKNOWN_OP' ? 400 : 500;
}

export async function startChronicleHostEndpoint(
  opts: { port?: number; portSetting?: string; trigger?: RehearsalTriggerDeps } = {},
): Promise<http.Server> {
  const settingPort = Number(opts.portSetting);
  const port = opts.port ?? (Number.isFinite(settingPort) && settingPort > 0 ? settingPort : DEFAULT_PORT);
  const server = http.createServer(createChronicleHostHandler(opts.trigger));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, BIND_HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });
  log.info('Chronicle host endpoint started', { port, host: BIND_HOST });
  return server;
}
