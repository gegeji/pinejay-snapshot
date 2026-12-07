import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';

import { failureClassOfStatus, recordUpstreamCall } from '../../shared/util/instrumented-fetch.js';

export type HttpsAttempt =
  | { kind: 'response'; status: number; body: string }
  | { kind: 'error'; code: string; message: string; tlsEstablished: boolean };

export type HttpsPost = (url: string, token: string, body: string) => HttpsAttempt;
export type HttpsPostAsync = (url: string, token: string, body: string) => Promise<HttpsAttempt>;

export type ClassifiedAttempt =
  { kind: 'envelope'; body: string } | { kind: 'failed'; delivered: 'no' | 'maybe'; reason: string };

const REQUEST_TIMEOUT_MS = 100_000;

const NOT_DELIVERED_STATUSES = new Set([400, 401, 403, 404, 405, 413, 429, 502, 503, 521, 522, 523, 530]);

export function classifyHttpsAttempt(attempt: HttpsAttempt): ClassifiedAttempt {
  if (attempt.kind === 'error')
    return {
      kind: 'failed',
      delivered: attempt.tlsEstablished ? 'maybe' : 'no',
      reason: `${attempt.code} ${attempt.tlsEstablished ? 'after' : 'before'} TLS: ${attempt.message}`.slice(0, 300),
    };
  if (attempt.status === 200) return { kind: 'envelope', body: attempt.body };
  return {
    kind: 'failed',
    delivered: NOT_DELIVERED_STATUSES.has(attempt.status) ? 'no' : 'maybe',
    reason: `HTTP ${attempt.status}: ${attempt.body.slice(0, 200)}`,
  };
}

const REQUEST_HELPER = `
import https from 'node:https';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const { url, token, body, timeoutMs } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
let tls = false;
let done = false;
let timer;
const finish = (text) => {
  if (done) return;
  done = true;
  clearTimeout(timer);
  process.stdout.write(text, () => process.exit(0));
};
const fail = (error) =>
  finish('E ' + String(error?.code ?? error?.name ?? 'UNKNOWN') + ' ' + (tls ? 'after-tls' : 'before-tls') + '\\n' + String(error?.message ?? error));
try {
  const request = https.request(
    url,
    {
      method: 'POST',
      agent: false,
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
    },
    (response) => {
      const parts = [];
      response.on('data', (part) => parts.push(part));
      response.on('end', () => finish('R ' + response.statusCode + '\\n' + Buffer.concat(parts).toString('utf8')));
      response.on('error', fail);
    },
  );
  request.on('socket', (socket) => socket.once('secureConnect', () => { tls = true; }));
  request.on('error', fail);
  timer = setTimeout(() => {
    fail({ code: 'TIMEOUT', message: 'request timed out' });
    request.destroy();
  }, timeoutMs);
  request.end(body);
} catch (error) {
  fail(error);
}
`;

export function parseHelperOutput(output: string): HttpsAttempt {
  const newline = output.indexOf('\n');
  const head = newline < 0 ? output : output.slice(0, newline);
  const rest = newline < 0 ? '' : output.slice(newline + 1);
  const response = /^R (\d{3})$/.exec(head);
  if (response) return { kind: 'response', status: Number(response[1]), body: rest };
  const error = /^E (\S+) (before|after)-tls$/.exec(head);
  if (error) return { kind: 'error', code: error[1], message: rest, tlsEstablished: error[2] === 'after' };
  return { kind: 'error', code: 'HELPER_OUTPUT', message: output.slice(0, 200), tlsEstablished: true };
}

const HELPER_ARGS = ['--input-type=module', '-e', REQUEST_HELPER];
const HELPER_OPTIONS = {
  encoding: 'utf8' as const,
  maxBuffer: 128 * 1024 * 1024,
  timeout: REQUEST_TIMEOUT_MS + 10_000,
};
const helperInput = (url: string, token: string, body: string) =>
  JSON.stringify({ url, token, body, timeoutMs: REQUEST_TIMEOUT_MS });
const helperFailed = (error: unknown): HttpsAttempt => ({
  kind: 'error',
  code: 'HELPER_FAILED',
  message: error instanceof Error ? error.message : String(error),
  tlsEstablished: true,
});

export const postWorkRpc: HttpsPost = (url, token, body) => {
  try {
    const output = execFileSync(process.execPath, HELPER_ARGS, {
      ...HELPER_OPTIONS,
      input: helperInput(url, token, body),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return parseHelperOutput(output);
  } catch (error) {
    return helperFailed(error);
  }
};

const postWorkRpcAsyncUntimed: HttpsPostAsync = (url, token, body) =>
  new Promise((resolve) => {
    const child = execFile(process.execPath, HELPER_ARGS, HELPER_OPTIONS, (error, stdout) => {
      resolve(error ? helperFailed(error) : parseHelperOutput(stdout));
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(helperInput(url, token, body));
  });

export const postWorkRpcAsync: HttpsPostAsync = async (url, token, body) => {
  const startedAt = performance.now();
  const attempt = await postWorkRpcAsyncUntimed(url, token, body);
  let host = 'unknown';
  try {
    host = new URL(url).hostname;
  } catch {}
  const common = { source: 'development-authority', host, durationMs: performance.now() - startedAt };
  if (attempt.kind === 'response') {
    const failureClass = failureClassOfStatus(attempt.status);
    recordUpstreamCall({
      ...common,
      outcome: `${Math.floor(attempt.status / 100)}xx`,
      failureClass,
      status: attempt.status,
      error: failureClass ? `HTTP ${attempt.status}` : '',
    });
  } else {
    const timedOut = attempt.code === 'TIMEOUT';
    recordUpstreamCall({
      ...common,
      outcome: timedOut ? 'timeout' : 'network',
      failureClass: timedOut ? 'timeout' : 'network',
      status: null,
      error: timedOut ? 'request timed out' : attempt.code,
    });
  }
  return attempt;
};

export const ACCESS_TOKEN_ENV = 'NANOCLAW_WORK_AUTHORITY_TOKEN';

export const ACCESS_TOKEN_FILE = 'work-authority-token';

export function readAccessToken(source: { envValue: string | undefined; file: () => string }): string | null {
  const fromEnv = source.envValue?.trim();
  if (fromEnv) return fromEnv;
  const file = source.file();
  try {
    return fs.readFileSync(file, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

export function hostAccessToken(host: {
  settings: { get(key: string, options: { source: 'process' }): string | undefined };
  install: { credentialPath(fileName: string): string };
}): string | null {
  return readAccessToken({
    envValue: host.settings.get(ACCESS_TOKEN_ENV, { source: 'process' }),
    file: () => host.install.credentialPath(ACCESS_TOKEN_FILE),
  });
}
