import { spawn } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import net from 'node:net';

export const WORK_RPC_PATH = '/work-rpc';

export type RpcRun = { kind: 'exit'; code: number | null; stdout: string } | { kind: 'timeout' } | { kind: 'oversize' };

export interface GatewayLogEntry {
  at: string;
  ip: string;
  token: string | null;
  operation: string | null;
  method: string | null;
  status: number;
  outcome: 'ok' | 'rejected' | 'unknown' | null;
  ms: number;
}

export interface GatewayOptions {
  verifyToken: (token: string | undefined) => { id: string } | null;
  runRpc: (body: Buffer) => Promise<RpcRun>;
  log: (entry: GatewayLogEntry) => void;
  now?: () => number;
  maxBodyBytes?: number;
  concurrency?: number;
  queueLimit?: number;
  failureLimit?: number;
  failureWindowMs?: number;
  blockMs?: number;
  trackedSources?: number;
}

export const GATEWAY_DEFAULTS = {
  maxBodyBytes: 4 * 1024 * 1024,
  maxResponseBytes: 64 * 1024 * 1024,
  concurrency: 4,
  queueLimit: 16,
  rpcTimeoutMs: 90_000,
  failureLimit: 10,
  failureWindowMs: 10 * 60_000,
  blockMs: 10 * 60_000,
  trackedSources: 10_000,
} as const;

class BodyTooLarge extends Error {}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new BodyTooLarge());
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sourceIp(req: IncomingMessage): string {
  const header = req.headers['cf-connecting-ip'];
  const value = typeof header === 'string' ? header.trim() : '';
  return net.isIP(value) ? value : 'unknown';
}

function bearer(req: IncomingMessage): string | undefined {
  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
  return match?.[1];
}

export function createAuthorityGateway(options: GatewayOptions): (req: IncomingMessage, res: ServerResponse) => void {
  const now = options.now ?? Date.now;
  const maxBodyBytes = options.maxBodyBytes ?? GATEWAY_DEFAULTS.maxBodyBytes;
  const concurrency = options.concurrency ?? GATEWAY_DEFAULTS.concurrency;
  const queueLimit = options.queueLimit ?? GATEWAY_DEFAULTS.queueLimit;
  const failureLimit = options.failureLimit ?? GATEWAY_DEFAULTS.failureLimit;
  const failureWindowMs = options.failureWindowMs ?? GATEWAY_DEFAULTS.failureWindowMs;
  const blockMs = options.blockMs ?? GATEWAY_DEFAULTS.blockMs;
  const trackedSources = options.trackedSources ?? GATEWAY_DEFAULTS.trackedSources;

  const failures = new Map<string, { at: number[]; blockedUntil: number }>();
  let active = 0;
  const waiting: Array<() => void> = [];

  const blocked = (ip: string) => (failures.get(ip)?.blockedUntil ?? 0) > now();
  const recordFailure = (ip: string) => {
    const entry = failures.get(ip) ?? { at: [], blockedUntil: 0 };
    failures.delete(ip);
    const cutoff = now() - failureWindowMs;
    entry.at = [...entry.at.filter((t) => t > cutoff), now()];
    if (entry.at.length >= failureLimit) {
      entry.blockedUntil = now() + blockMs;
      entry.at = [];
    }
    failures.set(ip, entry);
    if (failures.size > trackedSources) failures.delete(failures.keys().next().value as string);
  };

  const acquire = (): Promise<void> | null => {
    if (active < concurrency) {
      active += 1;
      return Promise.resolve();
    }
    if (waiting.length >= queueLimit) return null;
    return new Promise((resolve) => waiting.push(resolve));
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  };

  return (req, res) => {
    const started = now();
    const ip = sourceIp(req);
    const entry: GatewayLogEntry = {
      at: new Date(started).toISOString(),
      ip,
      token: null,
      operation: null,
      method: null,
      status: 0,
      outcome: null,
      ms: 0,
    };
    const finish = (status: number, body: string, contentType = 'application/json') => {
      entry.status = status;
      entry.ms = now() - started;
      options.log(entry);
      if (!res.headersSent) res.writeHead(status, { 'content-type': contentType, 'cache-control': 'no-store' });
      res.end(body);
    };
    const refuse = (status: number, error: string) => finish(status, JSON.stringify({ ok: false, error }));

    void (async () => {
      const pathname = new URL(req.url ?? '/', 'http://gateway').pathname;
      if (pathname !== WORK_RPC_PATH) return refuse(404, 'not_found');
      if (req.method !== 'POST') return refuse(405, 'method_not_allowed');
      if (blocked(ip)) return refuse(429, 'too_many_failures');
      const identity = options.verifyToken(bearer(req));
      if (!identity) {
        recordFailure(ip);
        return refuse(401, 'unauthenticated');
      }
      entry.token = identity.id;

      let body: Buffer;
      try {
        body = await readBody(req, maxBodyBytes);
      } catch (error) {
        return error instanceof BodyTooLarge ? refuse(413, 'body_too_large') : refuse(400, 'unreadable_body');
      }
      let request: { operation?: unknown; method?: unknown };
      try {
        request = JSON.parse(body.toString('utf8')) as typeof request;
      } catch {
        return refuse(400, 'invalid_json');
      }
      entry.operation = typeof request?.operation === 'string' ? request.operation : null;
      entry.method = typeof request?.method === 'string' ? request.method : null;
      if (entry.operation !== 'query' && entry.operation !== 'invoke') return refuse(400, 'unsupported_operation');

      const slot = acquire();
      if (!slot) return refuse(503, 'busy');
      await slot;
      let run: RpcRun;
      try {
        run = await options.runRpc(body);
      } catch {
        run = { kind: 'exit', code: null, stdout: '' };
      } finally {
        release();
      }
      if (run.kind === 'timeout') {
        entry.outcome = 'unknown';
        return refuse(504, 'rpc_timeout');
      }
      if (run.kind === 'oversize') {
        entry.outcome = 'unknown';
        return refuse(500, 'rpc_response_too_large');
      }
      let envelope: { ok?: unknown; outcome?: unknown };
      try {
        envelope = JSON.parse(run.stdout) as typeof envelope;
      } catch {
        entry.outcome = 'unknown';
        return refuse(500, 'rpc_failed');
      }
      entry.outcome = envelope.ok === true ? 'ok' : envelope.outcome === 'rejected' ? 'rejected' : 'unknown';
      finish(200, run.stdout);
    })().catch(() => {
      if (!res.writableEnded) refuse(500, 'gateway_error');
    });
  };
}

export function spawnRpc(options: {
  node: string;
  codeRoot: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
}): (body: Buffer) => Promise<RpcRun> {
  const timeoutMs = options.timeoutMs ?? GATEWAY_DEFAULTS.rpcTimeoutMs;
  const maxResponseBytes = options.maxResponseBytes ?? GATEWAY_DEFAULTS.maxResponseBytes;
  return (body) =>
    new Promise((resolve) => {
      const child = spawn(
        options.node,
        ['--import', 'tsx', 'scripts/workflow-guard.ts', 'work-items', 'rpc', '--json'],
        { cwd: options.codeRoot, stdio: ['pipe', 'pipe', 'ignore'] },
      );
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const settle = (result: RpcRun) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const stop = (result: RpcRun) => {
        child.kill('SIGKILL');
        settle(result);
      };
      const timer = setTimeout(() => stop({ kind: 'timeout' }), timeoutMs);
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxResponseBytes) stop({ kind: 'oversize' });
        else chunks.push(chunk);
      });
      child.on('error', () => settle({ kind: 'exit', code: null, stdout: '' }));
      child.on('close', (code) => settle({ kind: 'exit', code, stdout: Buffer.concat(chunks).toString('utf8') }));
      child.stdin.on('error', () => undefined);
      child.stdin.end(body);
    });
}
