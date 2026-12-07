import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { initTestSessionDb, closeSessionDb, getInboundDb, getOutboundDb } from './db/connection.js';
import { setContinuation } from './db/session-state.js';
import { runPollLoop } from './poll-loop.js';
import { _setRuntimeEventsDirResolverForTests } from './structured-events.js';
import { CodexProvider } from '../shared/providers/codex.js';
import { memoryNoteForThread } from '../shared/providers/agent-instructions.js';
import { codexGuardHookCommand } from '../shared/providers/codex-guard-hook.js';

const FAKE_APP_SERVER = String.raw`
import fs from 'fs';
import readline from 'readline';
const log = process.env.FAKE_CODEX_TURN_LOG;
const status = process.env.FAKE_CODEX_TURN_STATUS || 'completed';
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined || msg.method === undefined) return;
  let result = {};
  if (msg.method === 'hooks/list') {
    result = { data: [{ hooks: [{ eventName: 'preToolUse', command: process.env.FAKE_CODEX_GUARD_COMMAND,
      enabled: true, trustStatus: 'trusted', key: 'guard', currentHash: 'h' }] }] };
  } else if (msg.method === 'mcpServerStatus/list') {
    result = { data: [] };
  } else if (msg.method === 'thread/start') {
    result = { thread: { id: 'fresh-thread' } };
  }
  send({ id: msg.id, result });
  if (msg.method !== 'turn/start') return;
  fs.appendFileSync(log, JSON.stringify(msg.params.input[0].text) + '\n');
  if (status === 'failed') {
    send({ method: 'turn/completed', params: { turn: { status: 'failed', error: { message: 'backend failed' } } } });
    return;
  }
  send({ method: 'item/completed', params: { item: { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: 'noted' } } });
  send({ method: 'turn/completed', params: {} });
});
`;

const NOTE_PREFIX = 'Current contents of AGENT_MEMORY.md';
const THREAD = 'thread-resumed';

let root = '';
let cwd = '';
let codexHome = '';
let turnLog = '';
const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  process.env[key] = value;
}

beforeEach(() => {
  initTestSessionDb();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-loop-codex-memory-'));
  cwd = path.join(root, 'agent');
  codexHome = path.join(root, 'home', '.codex');
  turnLog = path.join(root, 'turns.log');
  const bin = path.join(root, 'bin');
  for (const dir of [cwd, codexHome, bin, path.join(root, 'events')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, 'fake-app-server.mjs'), FAKE_APP_SERVER);
  fs.writeFileSync(
    path.join(bin, 'codex'),
    `#!/bin/sh\nexec "${process.execPath}" "${path.join(root, 'fake-app-server.mjs')}" "$@"\n`,
    { mode: 0o755 },
  );
  setEnv('HOME', path.join(root, 'home'));
  setEnv('CODEX_HOME', codexHome);
  setEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
  setEnv('FAKE_CODEX_TURN_LOG', turnLog);
  setEnv('FAKE_CODEX_GUARD_COMMAND', codexGuardHookCommand());
  setEnv('FAKE_CODEX_TURN_STATUS', 'completed');
  _setRuntimeEventsDirResolverForTests(() => path.join(root, 'events'));
});

afterEach(() => {
  _setRuntimeEventsDirResolverForTests(null);
  closeSessionDb();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete savedEnv[key];
  }
  fs.rmSync(root, { recursive: true, force: true });
});

function insertChat(id: string, text: string): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, trigger, content)
       VALUES (?, 'chat', datetime('now'), 'pending', 1, ?)`,
    )
    .run(id, JSON.stringify({ sender: 'Wen', text }));
}

function ackStatusOf(id: string): string | undefined {
  const row = getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as
    { status: string } | undefined;
  return row?.status;
}

function turnInputs(): string[] {
  if (!fs.existsSync(turnLog)) return [];
  return fs
    .readFileSync(turnLog, 'utf-8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string);
}

async function waitFor(cond: () => boolean, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: condition not met within timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function runContainer(messageId: string, expectedTurns: number): Promise<void> {
  insertChat(messageId, `message ${messageId}`);
  const stop = new AbortController();
  const loop = runPollLoop({
    provider: new CodexProvider({ env: { CODEX_MODEL: 'gpt-test' } }),
    providerName: 'codex',
    cwd,
    stopSignal: stop.signal,
    exitProcess: () => undefined,
  });
  try {
    await waitFor(() => turnInputs().length >= expectedTurns && ackStatusOf(messageId) !== undefined);
    await waitFor(() => ackStatusOf(messageId) !== 'processing');
  } finally {
    stop.abort();
    await loop;
  }
}

function seedChangedMemory(): void {
  fs.writeFileSync(path.join(cwd, 'AGENT_MEMORY.md'), 'first\n');
  memoryNoteForThread(THREAD, false, codexHome, cwd);
  fs.writeFileSync(path.join(cwd, 'AGENT_MEMORY.md'), 'second\n');
  setContinuation('codex', THREAD);
}

describe('Codex memory note through the poll loop', () => {
  it('sends a changed memory once and not again after a container restart', async () => {
    seedChangedMemory();

    await runContainer('m-1', 1);
    await runContainer('m-2', 2);

    const [first, second] = turnInputs();
    expect(first).toContain(NOTE_PREFIX);
    expect(first).toContain('second');
    expect(second).not.toContain(NOTE_PREFIX);
  }, 60_000);

  it('sends the note again after a failed turn', async () => {
    seedChangedMemory();

    setEnv('FAKE_CODEX_TURN_STATUS', 'failed');
    await runContainer('m-1', 1);
    process.env.FAKE_CODEX_TURN_STATUS = 'completed';
    await runContainer('m-2', 2);

    const [first, second] = turnInputs();
    expect(first).toContain(NOTE_PREFIX);
    expect(second).toContain(NOTE_PREFIX);
    expect(second).toContain('second');
  }, 60_000);
});
