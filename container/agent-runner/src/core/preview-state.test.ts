import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { closeSessionDb, initTestSessionDb } from './db/connection.js';
import type { MessageInRow } from './db/messages-in.js';
import {
  filterPreviewText,
  PREVIEW_STATE_FILE,
  previewDestinationForTurn,
  previewToolObservers,
  PreviewStateWriter,
  removeStalePreviewState,
  type PreviewState,
} from './preview-state.js';

const ORIGIN = { channelType: 'telegram', platformId: 'tg-chat' };
const DESTINATIONS: Record<string, { type: 'channel' | 'agent'; channelType?: string; platformId?: string }> = {
  here: { type: 'channel', channelType: 'telegram', platformId: 'tg-chat' },
  elsewhere: { type: 'channel', channelType: 'telegram', platformId: 'other-chat' },
  helper: { type: 'agent' },
};
const resolve = (name: string) => {
  const found = DESTINATIONS[name];
  return found ? { name, displayName: name, ...found } : undefined;
};
const filter = (raw: string) => filterPreviewText(raw, ORIGIN, resolve);

describe('filterPreviewText', () => {
  it('shows only blocks addressed to the turn origin', () => {
    expect(filter('<message to="here">hello</message><message to="elsewhere">secret</message>')).toBe('hello');
    expect(filter('<message to="elsewhere">secret</message>')).toBe('');
    expect(filter('<message to="helper">task for the helper</message>')).toBe('');
  });

  it('hides text outside blocks once a block exists, and <internal> everywhere', () => {
    expect(filter('thinking out loud <message to="here">answer</message> tail')).toBe('answer');
    expect(filter('<internal>plan</internal><message to="here">answer <internal>aside</internal>more</message>')).toBe(
      'answer more',
    );
  });

  it('shows the plain text as the reply when no block has appeared, as the final dispatch does', () => {
    expect(filter('plain reply so far')).toBe('plain reply so far');
    expect(filter('<internal>plan</internal>visible')).toBe('visible');
  });

  it('shows an unclosed block as far as it has arrived', () => {
    expect(filter('<message to="here">first part')).toBe('first part');
    expect(filter('<message to="here">first</message><message to="here">second par')).toBe('first\n\nsecond par');
    expect(filter('<message to="elsewhere">not for this chat')).toBe('');
  });

  it('never shows an unfinished <internal> section or a half-typed tag', () => {
    expect(filter('<message to="here">before <internal>drafting')).toBe('before');
    expect(filter('<message to="here">before</mes')).toBe('before');
    expect(filter('<message to="here">before <inter')).toBe('before');
    expect(filter('<message to="he')).toBe('');
    expect(filter('<internal>only a plan')).toBe('');
  });

  it('treats the placeholder name of an unregistered origin as the origin', () => {
    expect(filter('<message to="unknown:telegram:tg-chat">hi</message>')).toBe('hi');
    expect(filter('<message to="unknown:telegram:else">no</message>')).toBe('');
  });
});

describe('previewDestinationForTurn', () => {
  beforeEach(() => initTestSessionDb());
  afterEach(() => closeSessionDb());

  const row = (over: Partial<MessageInRow>): MessageInRow =>
    ({
      id: 'm1',
      kind: 'chat',
      trigger: 1,
      content: '{}',
      ...over,
    }) as MessageInRow;
  const routing = { channelType: 'telegram', platformId: 'tg-chat', threadId: 't1', inReplyTo: 'm1' };

  it('gives a conversation turn its destination', () => {
    expect(previewDestinationForTurn([row({})], routing)).toEqual({
      channelType: 'telegram',
      platformId: 'tg-chat',
      threadId: 't1',
    });
  });

  it('gives no destination to task, silent-task and unrouted turns', () => {
    expect(previewDestinationForTurn([row({ kind: 'task' })], routing)).toBeNull();
    expect(
      previewDestinationForTurn(
        [row({ kind: 'task', content: JSON.stringify({ suppress_result_text: true }) })],
        routing,
      ),
    ).toBeNull();
    expect(previewDestinationForTurn([row({})], { ...routing, channelType: null })).toBeNull();
    expect(previewDestinationForTurn([row({})], { ...routing, platformId: null })).toBeNull();
  });
});

describe('PreviewStateWriter', () => {
  let dir: string;
  let clock: number;
  let timers: Array<{ at: number; fn: () => void; cancelled: boolean }>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-state-'));
    clock = 1_000_000;
    timers = [];
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const file = () => path.join(dir, PREVIEW_STATE_FILE);
  const read = (): PreviewState => JSON.parse(fs.readFileSync(file(), 'utf8')) as PreviewState;
  const advance = (ms: number) => {
    clock += ms;
    for (const timer of timers) {
      if (!timer.cancelled && timer.at <= clock) {
        timer.cancelled = true;
        timer.fn();
      }
    }
  };
  const make = (extra: Partial<ConstructorParameters<typeof PreviewStateWriter>[0]> = {}) =>
    new PreviewStateWriter({
      dir,
      turnId: 'turn-1',
      destination: { channelType: 'telegram', platformId: 'tg-chat', threadId: 't1' },
      filter: (raw) => raw,
      now: () => clock,
      setTimer: (fn, ms) => {
        const timer = { at: clock + ms, fn, cancelled: false };
        timers.push(timer);
        return timer;
      },
      clearTimer: (handle) => {
        (handle as { cancelled: boolean }).cancelled = true;
      },
      ...extra,
    });

  it('writes the first state at once, with turn id, destination, sequence 1 and working phase', () => {
    const writer = make();
    writer.textDelta('Hel');
    expect(read()).toEqual({
      turnId: 'turn-1',
      seq: 1,
      phase: 'working',
      destination: { channelType: 'telegram', platformId: 'tg-chat', threadId: 't1' },
      text: 'Hel',
      tools: [],
    });
  });

  it('merges changes inside the interval into one later write with the next sequence number', () => {
    const writer = make();
    writer.textDelta('a');
    writer.textDelta('b');
    writer.textDelta('c');
    expect(read()).toMatchObject({ seq: 1, text: 'a' });
    advance(500);
    expect(read().seq).toBe(1);
    advance(500);
    expect(read()).toMatchObject({ seq: 2, text: 'abc' });
    writer.textDelta('d');
    advance(999);
    expect(read().seq).toBe(2);
    advance(1);
    expect(read()).toMatchObject({ seq: 3, text: 'abcd' });
  });

  it('does not rewrite a state that has not changed', () => {
    const writer = make({ filter: () => 'same' });
    writer.textDelta('a');
    writer.textDelta('b');
    advance(1000);
    expect(read().seq).toBe(1);
  });

  it('records tool names and status without arguments or results', () => {
    const writer = make();
    writer.toolStarted('call-1', 'Bash');
    advance(1000);
    writer.toolEnded('call-1', 'Bash', true);
    writer.toolStarted('call-2', 'mcp__nanoclaw__send_file');
    advance(1000);
    writer.toolEnded('call-2', 'mcp__nanoclaw__send_file', false);
    advance(1000);
    expect(read().tools).toEqual([
      { id: 'call-1', name: 'Bash', status: 'ok' },
      { id: 'call-2', name: 'mcp__nanoclaw__send_file', status: 'failed' },
    ]);
  });

  it('keeps only the description of a Bash call, cut to 60 code points on one line', () => {
    const writer = make();
    writer.toolStarted('b1', 'Bash', { command: 'cat /etc/secret', description: 'Show the\nfile', timeout: 5 });
    writer.toolStarted('b2', 'Bash', { command: 'ls', description: '长'.repeat(80) });
    writer.toolStarted('b3', 'Bash', { command: 'ls', description: 42 });
    writer.toolStarted('r1', 'Read', { file_path: '/x', description: 'not for Read' });
    advance(1000);
    const tools = read().tools;
    expect(tools[0]).toEqual({ id: 'b1', name: 'Bash', status: 'running', detail: 'Show the file' });
    expect(tools[1]?.detail).toBe('长'.repeat(60) + '…');
    expect(tools[2]).toEqual({ id: 'b3', name: 'Bash', status: 'running' });
    expect(tools[3]).toEqual({ id: 'r1', name: 'Read', status: 'running' });
    const raw = fs.readFileSync(file(), 'utf8');
    expect(raw).not.toContain('secret');
    expect(raw).not.toContain('timeout');
    writer.toolEnded('b1', 'Bash', true);
    advance(1000);
    expect(read().tools[0]).toEqual({ id: 'b1', name: 'Bash', status: 'ok', detail: 'Show the file' });
  });

  it('keeps the description of a sub-agent call and never its prompt', () => {
    const writer = make();
    writer.toolStarted('t1', 'Task', {
      description: 'Find veristic portrait pages',
      prompt: 'Search /workspace/extra/kb/epub for private notes',
      subagent_type: 'general-purpose',
    });
    writer.toolStarted('a1', 'Agent', { description: 'Check the Louvre page', prompt: 'curl https://example.test' });
    advance(1000);
    expect(read().tools).toEqual([
      { id: 't1', name: 'Task', status: 'running', detail: 'Find veristic portrait pages' },
      { id: 'a1', name: 'Agent', status: 'running', detail: 'Check the Louvre page' },
    ]);
    const raw = fs.readFileSync(file(), 'utf8');
    expect(raw).not.toContain('/workspace');
    expect(raw).not.toContain('curl');
    expect(raw).not.toContain('general-purpose');
  });

  it('hands the tool call input of a start event to the writer', () => {
    const calls: unknown[][] = [];
    const observers = previewToolObservers({
      toolStarted: (...args: unknown[]) => calls.push(args),
      toolEnded: () => undefined,
    } as unknown as PreviewStateWriter);
    const start = observers.find((o) => o.type === 'tool_execution_start')!;
    start.handle({
      type: 'tool_execution_start',
      turnId: null,
      provider: 'claude',
      at: '',
      toolCallId: 'c1',
      toolName: 'Bash',
      input: { description: 'x' },
    } as never);
    expect(calls).toEqual([['c1', 'Bash', { description: 'x' }]]);
  });

  it('replaces the file atomically and leaves no temporary file', () => {
    const writer = make();
    writer.textDelta('a');
    advance(1000);
    writer.textDelta('b');
    advance(1000);
    expect(fs.readdirSync(dir)).toEqual([PREVIEW_STATE_FILE]);

    const before = fs.readFileSync(file(), 'utf8');
    const errors: string[] = [];
    const broken = make({ dir: path.join(dir, 'missing'), onError: (m) => errors.push(m) });
    broken.textDelta('x');
    expect(errors).toHaveLength(1);
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
  });

  it('writes a final done state and then removes the file', () => {
    const writer = make();
    writer.textDelta('answer');
    advance(1000);
    const seenAtFinish: PreviewState[] = [];
    const realRename = fs.renameSync;
    (fs as { renameSync: typeof fs.renameSync }).renameSync = ((from: string, to: string) => {
      realRename(from, to);
      seenAtFinish.push(read());
    }) as typeof fs.renameSync;
    try {
      writer.finish();
    } finally {
      (fs as { renameSync: typeof fs.renameSync }).renameSync = realRename;
    }
    expect(seenAtFinish).toHaveLength(1);
    expect(seenAtFinish[0]).toMatchObject({ phase: 'done', text: 'answer', seq: 2 });
    expect(fs.existsSync(file())).toBe(false);
  });

  it('writes nothing for a turn that produced no text and no tools, and ignores later events', () => {
    const writer = make();
    writer.finish();
    expect(fs.existsSync(file())).toBe(false);
    writer.textDelta('late');
    expect(fs.existsSync(file())).toBe(false);
  });

  it('cancels a pending write when the turn finishes', () => {
    const writer = make();
    writer.textDelta('a');
    writer.textDelta('b');
    writer.finish();
    advance(5000);
    expect(fs.existsSync(file())).toBe(false);
  });

  it('starts the text over at a restart marker', () => {
    const writer = make();
    writer.textDelta('first message');
    advance(1000);
    writer.textDelta('second', true);
    advance(1000);
    expect(read().text).toBe('second');
  });

  it('starts the text over after a message was sent mid-turn, keeping only later text', () => {
    let maxSeq = 5;
    let visible = false;
    const writer = make({
      startSeq: 5,
      outbound: { maxSeq: () => maxSeq, hasVisibleSince: () => visible },
    });
    writer.textDelta('written before the tool');
    advance(1000);
    maxSeq = 6;
    visible = true;
    writer.textDelta('after');
    advance(1000);
    expect(read().text).toBe('after');
    maxSeq = 7;
    visible = false;
    writer.textDelta(' more');
    advance(1000);
    expect(read().text).toBe('after more');
  });

  it('reports the start over even when the next event is a tool end, not text', () => {
    let maxSeq = 0;
    const writer = make({ outbound: { maxSeq: () => maxSeq, hasVisibleSince: () => true } });
    writer.textDelta('old');
    advance(1000);
    maxSeq = 1;
    writer.toolEnded('send', 'mcp__nanoclaw__send_message', true);
    advance(1000);
    expect(read().text).toBe('');
  });

  it('removes a file a crashed container left behind', () => {
    fs.writeFileSync(file(), '{}');
    removeStalePreviewState(dir);
    expect(fs.existsSync(file())).toBe(false);
  });

  it('applies the destination filter to the accumulated raw text', () => {
    const writer = make({ filter: (raw) => filterPreviewText(raw, ORIGIN, resolve) });
    writer.textDelta('<message to="here">hi');
    advance(1000);
    writer.textDelta('</message><message to="elsewhere">no</message>');
    advance(1000);
    expect(read().text).toBe('hi');
  });

  it('contains a throwing filter on text, tool events and finish, and reports it', () => {
    const errors: string[] = [];
    const writer = make({
      filter: () => {
        throw new Error('db busy');
      },
      onError: (m) => errors.push(m),
    });
    expect(() => writer.textDelta('a')).not.toThrow();
    expect(() => writer.toolStarted('c1', 'Bash')).not.toThrow();
    expect(() => writer.toolEnded('c1', 'Bash', true)).not.toThrow();
    advance(1000);
    expect(() => writer.finish()).not.toThrow();
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.every((m) => m === 'db busy')).toBe(true);
    expect(fs.existsSync(file())).toBe(false);
  });

  it('removes the file at finish even when the final state cannot be built', () => {
    let broken = false;
    const writer = make({
      filter: (raw) => {
        if (broken) throw new Error('db busy');
        return raw;
      },
      onError: () => {},
    });
    writer.textDelta('a');
    expect(fs.existsSync(file())).toBe(true);
    broken = true;
    writer.finish();
    expect(fs.existsSync(file())).toBe(false);
  });

  it('survives an error sink that throws', () => {
    const writer = make({
      filter: () => {
        throw new Error('x');
      },
      onError: () => {
        throw new Error('sink');
      },
    });
    expect(() => writer.textDelta('a')).not.toThrow();
    expect(() => writer.finish()).not.toThrow();
  });
});
