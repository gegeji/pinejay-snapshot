/**
 * Hand a Lody conversation to the wiki, or read how it went.
 *
 *   wiki-ingest submit <file.json>   prints the ingest id and its state
 *   wiki-ingest status <ingest id>   prints the state and, once done, the pages
 *
 * It calls the Host's local board listener on this machine only, with the
 * Lody token the operator issued (`ncl wiki-ingest issue-token`). The token is
 * read from the file `PINEJAY_WIKI_INGEST_TOKEN_FILE`, never from the command
 * line; the listener is `PINEJAY_WIKI_INGEST_URL`, by default the local board
 * port. The file shape is the ingest body described in the wiki design.
 */
import fs from 'node:fs';

const PREFIX = '/api/runtime-board/wiki/external';

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

function baseUrl(): string {
  const configured = process.env.PINEJAY_WIKI_INGEST_URL;
  const url = new URL(configured || `http://127.0.0.1:${process.env.NANOCLAW_RUNTIME_BOARD_PORT || '3010'}`);
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost' && url.hostname !== '[::1]') {
    fail('PINEJAY_WIKI_INGEST_URL must be the local listener on this machine');
  }
  return url.origin;
}

function token(): string {
  const file = process.env.PINEJAY_WIKI_INGEST_TOKEN_FILE;
  if (!file) fail('Set PINEJAY_WIKI_INGEST_TOKEN_FILE to the file holding the Lody token');
  let value: string;
  try {
    value = fs.readFileSync(file, 'utf8').trim();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const path = JSON.stringify(file);
    if (code === 'ENOENT') fail(`Token file ${path} does not exist`);
    if (code === 'EACCES' || code === 'EPERM' || code === 'ERR_ACCESS_DENIED')
      fail(`Permission denied reading token file ${path}`);
    fail(`Cannot read token file ${path} (${code ?? 'read error'})`);
  }
  if (!value) fail(`${file} is empty`);
  return value;
}

async function call(method: 'GET' | 'POST', path: string, body?: string): Promise<void> {
  const origin = baseUrl();
  const response = await fetch(`${origin}${PREFIX}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token()}`,
      host: new URL(origin).host,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body,
  });
  const text = await response.text();
  process.stdout.write(`${text}\n`);
  if (!response.ok) process.exit(1);
}

const [action, argument] = process.argv.slice(2);
if (action === 'submit' && argument) {
  const body = fs.readFileSync(argument, 'utf8');
  try {
    JSON.parse(body);
  } catch {
    fail(`${argument} is not JSON`);
  }
  await call('POST', '/ingest', body);
} else if (action === 'status' && argument && /^[A-Za-z0-9_-]{1,64}$/.test(argument)) {
  await call('GET', `/ingests/${argument}`);
} else {
  fail('Usage: wiki-ingest submit <file.json> | wiki-ingest status <ingest id>');
}
