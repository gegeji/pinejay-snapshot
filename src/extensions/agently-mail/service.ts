import type http from 'node:http';

import type { ContainerServiceIdentity } from '../../shared/contracts/host-service.js';
import { log } from '../../shared/log.js';
import { checkAgentlyCommand } from './commands.js';

export const AGENTLY_MAIL_PATH_PREFIX = '/agently-mail';
export const AGENTLY_MAIL_RUN_PATH = `${AGENTLY_MAIL_PATH_PREFIX}/run`;
export const AGENTLY_OUTPUT_MAX_CHARS = 100_000;
const AGENTLY_DETAIL_MAX_CHARS = 2_000;
const AGENTLY_QUEUE_MAX = 8;
const AGENTLY_BODY_MAX_BYTES = 16 * 1024;
const AUTH_FAILURE = /expired|unauthori[sz]ed|\b401\b|invalid[_ ]token/i;

export interface AgentlyRunResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
}

export type AgentlyRunner = (args: readonly string[]) => Promise<AgentlyRunResult>;

export interface AgentlyMailServiceDeps {
  readonly resolveBearerIdentity: (bearer: string) => ContainerServiceIdentity | null;
  readonly run: AgentlyRunner;
}

export function serialRunner(run: AgentlyRunner, maxQueued = AGENTLY_QUEUE_MAX) {
  let tail: Promise<unknown> = Promise.resolve();
  let queued = 0;
  return {
    submit<T>(work: (run: AgentlyRunner) => Promise<T>): Promise<T> | null {
      if (queued >= maxQueued) return null;
      queued += 1;
      const next = tail.then(() => work(run));
      tail = next.then(
        () => undefined,
        () => undefined,
      );
      return next.finally(() => {
        queued -= 1;
      });
    },
  };
}

function failedOnAuth(result: AgentlyRunResult): boolean {
  return !result.timedOut && result.exitCode !== 0 && AUTH_FAILURE.test(`${result.stderr}\n${result.stdout}`);
}

export async function runWithRefresh(run: AgentlyRunner, args: readonly string[]): Promise<AgentlyRunResult> {
  const first = await run(args);
  if (!failedOnAuth(first)) return first;
  const refresh = await run(['auth', 'refresh']);
  if (refresh.exitCode !== 0) return first;
  return run(args);
}

function tail(text: string, max: number): string {
  return text.length > max ? text.slice(text.length - max) : text;
}

function endJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req: http.IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= AGENTLY_BODY_MAX_BYTES) chunks.push(chunk);
    });
    req.on('end', () => resolve(size > AGENTLY_BODY_MAX_BYTES ? null : Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function bearerOf(req: http.IncomingMessage): string | null {
  const auth = req.headers.authorization;
  return typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() || null : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export function agentlyResponse(result: AgentlyRunResult): { status: number; body: Record<string, unknown> } {
  if (result.timedOut) return { status: 504, body: { ok: false, error: 'agently-cli timed out' } };
  const text = result.stdout.trim();
  const parsed = result.truncated ? undefined : parseJson(text);
  const reportedFailure = typeof parsed === 'object' && parsed !== null && (parsed as { ok?: unknown }).ok === false;
  if (result.exitCode !== 0 || reportedFailure) {
    return {
      status: 502,
      body: {
        ok: false,
        error:
          result.exitCode !== 0
            ? `agently-cli exited with ${result.exitCode ?? 'no code'}`
            : 'agently-cli reported a failure',
        stderr: tail(result.stderr.trim(), AGENTLY_DETAIL_MAX_CHARS),
        stdout: tail(text, AGENTLY_DETAIL_MAX_CHARS),
      },
    };
  }
  if (parsed !== undefined) return { status: 200, body: { ok: true, result: parsed } };
  const cut = text.length > AGENTLY_OUTPUT_MAX_CHARS;
  return {
    status: 200,
    body: {
      ok: true,
      text: cut ? text.slice(0, AGENTLY_OUTPUT_MAX_CHARS) : text,
      truncated: cut || result.truncated,
    },
  };
}

export function createAgentlyMailHandler(deps: AgentlyMailServiceDeps): http.RequestListener {
  const queue = serialRunner(deps.run);
  return (req, res) => {
    void handle(req, res).catch((err) => {
      log.error('Agently mail request failed', { err });
      if (!res.headersSent) endJson(res, 500, { ok: false, error: 'agently mail service error' });
    });
  };

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'POST' || url.pathname !== AGENTLY_MAIL_RUN_PATH) {
      endJson(res, 404, { ok: false, error: 'not-found' });
      return;
    }
    const bearer = bearerOf(req);
    const identity = bearer ? deps.resolveBearerIdentity(bearer) : null;
    if (!identity) {
      endJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }
    const raw = await readBody(req);
    if (raw === null) {
      endJson(res, 413, { ok: false, error: 'body too large' });
      return;
    }
    const parsed = parseJson(raw);
    if (parsed === undefined) {
      endJson(res, 400, { ok: false, error: 'body must be JSON' });
      return;
    }
    const check = checkAgentlyCommand((parsed as { args?: unknown } | null)?.args);
    if (!check.ok) {
      endJson(res, 400, { ok: false, error: check.error });
      return;
    }
    const startedAt = Date.now();
    const pending = queue.submit((run) => runWithRefresh(run, check.args));
    if (!pending) {
      endJson(res, 429, { ok: false, error: 'too many mail requests are waiting; try again shortly' });
      return;
    }
    const result = await pending;
    log.info('Agently mail command finished', {
      agentGroupId: identity.agentGroupId,
      command: check.command,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs: Date.now() - startedAt,
    });
    const response = agentlyResponse(result);
    endJson(res, response.status, response.body);
  }
}
