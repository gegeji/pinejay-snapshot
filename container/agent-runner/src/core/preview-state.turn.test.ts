import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { EFFECTS_TABLE } from '@shared/effects.js';
import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './db/connection.js';
import { ensurePendingDir } from './db/runtime-events-pending.js';
import { writeMessageOut } from './db/messages-out.js';
import { runPollLoop } from './poll-loop.js';
import { PREVIEW_STATE_FILE, type PreviewState } from './preview-state.js';
import { _setRuntimeEventsDirResolverForTests } from './structured-events.js';
import type { AgentProvider, AgentQuery, ProviderEvent, QueryInput } from '../shared/providers/types.js';

let sessionDir = '';
let agentDir = '';
const eventsDir = () => path.join(os.tmpdir(), `preview-turn-events-${path.basename(sessionDir)}`);

beforeEach(() => {
  sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-turn-'));
  agentDir = path.join(sessionDir, 'agent');
  fs.mkdirSync(agentDir);
  ensurePendingDir(eventsDir());
  _setRuntimeEventsDirResolverForTests(() => eventsDir());
});

afterEach(() => {
  _setRuntimeEventsDirResolverForTests(null);
  fs.rmSync(eventsDir(), { recursive: true, force: true });
  fs.rmSync(sessionDir, { recursive: true, force: true });
});

const TURN_TIMEOUT_MS = 20_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function snapshot(): PreviewState | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(sessionDir, PREVIEW_STATE_FILE), 'utf8')) as PreviewState;
  } catch {
    return null;
  }
}

function seedHere(): void {
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('here', 'Here', 'channel', 'telegram', 'tg-chat', NULL)`,
    )
    .run();
}

function insertRow(id: string, kind: string, content: object, routed: boolean): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, trigger, content)
       VALUES (?, ?, datetime('now'), 'pending', ?, ?, ?, 1, ?)`,
    )
    .run(
      id,
      kind,
      routed ? 'tg-chat' : null,
      routed ? 'telegram' : null,
      routed ? 'tg-thread' : null,
      JSON.stringify(content),
    );
}

interface Run {
  seen: PreviewState[];
  inputs: QueryInput[];
  effectNames: string[];
  rows: Array<{
    kind: string;
    channel_type: string | null;
    platform_id: string | null;
    thread_id: string | null;
    content: string;
  }>;
}

async function runTurn(options: {
  previewState: boolean;
  row: { kind: string; content: object; routed: boolean };
  sendMidTurn?: boolean;
  breakDestinations?: boolean;
  throwError?: string;
}): Promise<Run> {
  initTestSessionDb();
  const run: Run = { seen: [], inputs: [], effectNames: [], rows: [] };
  const watcher = setInterval(() => {
    const state = snapshot();
    if (state && !run.seen.some((s) => s.seq === state.seq)) run.seen.push(state);
  }, 5);
  const caughtUp = async (done: (state: PreviewState) => boolean): Promise<void> => {
    if (!options.previewState) return;
    for (let i = 0; i < 400; i++) {
      const state = snapshot();
      if (state && done(state)) return;
      await sleep(10);
    }
  };
  try {
    seedHere();
    insertRow('in-1', options.row.kind, options.row.content, options.row.routed);
    const stop = new AbortController();
    const provider: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(input): AgentQuery {
        run.inputs.push(input);
        if (options.breakDestinations) getInboundDb().exec('DROP TABLE destinations');
        async function* stream(): AsyncGenerator<ProviderEvent> {
          try {
            yield { type: 'init', continuation: 'preview-turn' };
            yield { type: 'text-delta', text: 'scratch <message to="here">Hel' };
            if (options.throwError) throw new Error(options.throwError);
            if (options.row.routed && options.row.kind === 'chat') await caughtUp((s) => s.text === 'Hel');
            if (options.sendMidTurn) {
              writeMessageOut({
                id: 'tool-sent',
                in_reply_to: 'in-1',
                kind: 'chat',
                platform_id: 'tg-chat',
                channel_type: 'telegram',
                thread_id: 'tg-thread',
                content: JSON.stringify({ text: 'Sent by a tool' }),
              });
              yield { type: 'text-delta', text: '<message to="here">Sec' };
            }
            await input.neutralEvents?.emit({
              type: 'tool_execution_start',
              turnId: input.turnId ?? null,
              provider: 'test',
              at: new Date().toISOString(),
              toolCallId: 'call-1',
              toolName: 'Bash',
              input: { command: 'cat private-notes' },
            });
            if (options.row.routed && options.row.kind === 'chat') await caughtUp((s) => s.tools.length > 0);
            yield { type: 'text-delta', text: options.sendMidTurn ? 'ond' : 'lo' };
            yield { type: 'text-delta', text: ' more</message>' };
            if (options.row.routed && options.row.kind === 'chat') await caughtUp((s) => s.text.endsWith('more'));
            await sleep(30);
            yield {
              type: 'result',
              text: options.sendMidTurn ? '<message to="here">Second</message>' : '<message to="here">Hello</message>',
            };
          } finally {
            stop.abort();
          }
        }
        return { push() {}, end() {}, abort() {}, events: stream() };
      },
    };
    await runPollLoop({
      provider,
      providerName: 'test',
      cwd: agentDir,
      stopSignal: stop.signal,
      previewState: options.previewState,
      exitProcess: () => {},
    });
    run.effectNames = (
      getOutboundDb().prepare(`SELECT name FROM ${EFFECTS_TABLE} ORDER BY started_at`).all() as Array<{ name: string }>
    ).map((r) => r.name);
    run.rows = getOutboundDb()
      .prepare('SELECT kind, channel_type, platform_id, thread_id, content FROM messages_out ORDER BY seq')
      .all() as Run['rows'];
    return run;
  } finally {
    clearInterval(watcher);
    closeSessionDb();
  }
}

const CHAT = { kind: 'chat', content: { sender: 'Wen', text: 'hello' }, routed: true };

describe('preview state during a turn', () => {
  it(
    'shows the filtered text and tool names while the turn runs, then removes the file',
    async () => {
      const run = await runTurn({ previewState: true, row: CHAT });
      expect(run.inputs[0].textDeltas).toBe(true);
      expect(run.seen[0]).toMatchObject({
        phase: 'working',
        seq: 1,
        text: 'Hel',
        tools: [],
        destination: { channelType: 'telegram', platformId: 'tg-chat', threadId: 'tg-thread' },
      });
      expect(run.seen[0]?.turnId).toBeTruthy();
      const withTool = run.seen.find((s) => s.tools.length > 0);
      expect(withTool).toMatchObject({ text: 'Hel', tools: [{ id: 'call-1', name: 'Bash', status: 'running' }] });
      expect(run.seen.at(-1)).toMatchObject({ text: 'Hello more' });
      expect(run.seen.map((s) => s.seq)).toEqual(run.seen.map((_, i) => run.seen[0].seq + i));
      expect(JSON.stringify(run.seen)).not.toContain('private-notes');
      expect(snapshot()).toBeNull();
      expect(fs.readdirSync(sessionDir).sort()).toEqual(['agent']);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    'delivers the same final messages with the preview on as with it off',
    async () => {
      const off = await runTurn({ previewState: false, row: CHAT });
      const on = await runTurn({ previewState: true, row: CHAT });
      expect(off.rows.map((r) => JSON.parse(r.content))).toEqual([{ text: 'Hello' }]);
      expect(on.rows).toEqual(off.rows);
      expect(off.inputs[0].textDeltas).toBeUndefined();
      expect(off.seen).toEqual([]);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    'delivers the same final messages when a tool sent a message mid-turn',
    async () => {
      const off = await runTurn({ previewState: false, row: CHAT, sendMidTurn: true });
      const on = await runTurn({ previewState: true, row: CHAT, sendMidTurn: true });
      expect(on.rows).toEqual(off.rows);
      expect(on.rows.map((r) => JSON.parse(r.content).text)).toEqual(['Sent by a tool', 'Second']);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    'starts the text over after a tool sent a message mid-turn',
    async () => {
      const run = await runTurn({ previewState: true, row: CHAT, sendMidTurn: true });
      expect(run.seen[0]?.text).toBe('Hel');
      expect(run.seen.at(-1)?.text).toBe('Second more');
      expect(run.seen.some((s) => s.text.includes('Hel') && s.seq > run.seen[0].seq)).toBe(false);
    },
    TURN_TIMEOUT_MS,
  );

  it.each([
    ['a task turn', { kind: 'task', content: { prompt: 'run the report' }, routed: true }],
    ['a silent task turn', { kind: 'task', content: { prompt: 'quiet', suppress_result_text: true }, routed: true }],
    ['a turn with no conversation destination', { kind: 'chat', content: { text: 'hi' }, routed: false }],
  ])(
    'writes no state for %s',
    async (_name, row) => {
      const run = await runTurn({ previewState: true, row });
      expect(run.seen).toEqual([]);
      expect(run.inputs[0].textDeltas).toBeUndefined();
      expect(fs.readdirSync(sessionDir).sort()).toEqual(['agent']);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    'records the tool call in the effects ledger with the preview on',
    async () => {
      const run = await runTurn({ previewState: true, row: CHAT });
      expect(run.effectNames).toEqual(['Bash']);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    'keeps the turn working and its error visible when the preview cannot read its inputs',
    async () => {
      const run = await runTurn({
        previewState: true,
        row: CHAT,
        breakDestinations: true,
        throwError: 'provider exploded',
      });
      const texts = run.rows.map((r) => JSON.parse(r.content).text as string);
      expect(texts).toEqual(['Error: provider exploded']);
      expect(snapshot()).toBeNull();
      expect(fs.readdirSync(sessionDir).sort()).toEqual(['agent']);
    },
    TURN_TIMEOUT_MS,
  );
});
