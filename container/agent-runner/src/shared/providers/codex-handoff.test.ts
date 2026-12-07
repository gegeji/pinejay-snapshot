import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import type { AppServer, JsonRpcNotification } from './codex-app-server.js';
import {
  DEFAULT_HANDOFF_BYTES,
  codexHandoffBytes,
  continueFromRollout,
  findCodexRolloutPath,
  handOffCodexThread,
  handoffReason,
  isInitialContextItem,
  isUnsafeToResume,
  readModelVisibleHistory,
} from './codex-handoff.js';

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-handoff-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const OLD = '019e64cd-5759-7d81-83da-49a6e440aaaf';
const NEW = '019e64cd-0000-7000-8000-000000000001';

const msg = (role: string, text: string) => ({
  type: 'message',
  role,
  content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }],
});
const line = (type: string, payload: unknown) => JSON.stringify({ timestamp: '2026-01-01T00:00:00Z', type, payload });

function writeRollout(lines: string[]): string {
  const dir = path.join(tmp, 'sessions', '2026', '01', '01');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-01-01T00-00-00-${OLD}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => l + '\n').join(''));
  return file;
}

const compacted = (summary: string, kept: string[]) =>
  line('compacted', {
    message: summary,
    replacement_history: [
      msg('developer', 'old instructions'),
      msg('user', '<environment_context>\n  <cwd>/workspace/agent</cwd>\n</environment_context>'),
      ...kept.map((text) => msg('user', text)),
      msg('user', summary),
    ],
  });

describe('readModelVisibleHistory', () => {
  it('keeps the last compaction and the items after it, without the old setup', async () => {
    const file = writeRollout([
      line('session_meta', { id: OLD }),
      line('response_item', msg('user', 'before everything')),
      compacted('first summary', ['early question']),
      line('response_item', msg('assistant', 'dropped by the second compaction')),
      compacted('second summary', ['recent question']),
      line('event_msg', { type: 'token_count' }),
      line('response_item', msg('user', 'after the compaction')),
      line('response_item', { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: '{}' }),
      line('response_item', { type: 'function_call_output', call_id: 'c1', output: 'ok' }),
    ]);
    const history = await readModelVisibleHistory(file);
    expect(history.compactions).toBe(2);
    expect(history.items).toEqual([
      msg('user', 'recent question'),
      msg('user', 'second summary'),
      msg('user', 'after the compaction'),
      { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: 'ok' },
    ]);
  });

  it('keeps text holding U+2028 in one item', async () => {
    const text = 'line one line two end';
    const file = writeRollout([compacted('summary', []), line('response_item', msg('user', text))]);
    const history = await readModelVisibleHistory(file);
    expect(history.items.at(-1)).toEqual(msg('user', text));
  });

  it('reports no compaction for a rollout Codex never compacted', async () => {
    const file = writeRollout([line('response_item', msg('user', 'hi'))]);
    expect((await readModelVisibleHistory(file)).compactions).toBe(0);
  });

  it('uses the summary text of a compaction written without replacement history', async () => {
    const file = writeRollout([line('compacted', { message: 'old style summary' })]);
    expect((await readModelVisibleHistory(file)).items).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'old style summary' }] },
    ]);
  });
});

describe('encrypted items without an id', () => {
  it('drops them and falls back to the summary text of their compaction', async () => {
    const file = writeRollout([
      line('compacted', {
        message: 'plain summary',
        replacement_history: [msg('user', 'kept question'), { type: 'compaction', encrypted_content: 'opaque' }],
      }),
      line('response_item', { type: 'reasoning', encrypted_content: 'opaque', summary: [] }),
      line('response_item', { type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque', summary: [] }),
    ]);
    expect((await readModelVisibleHistory(file)).items).toEqual([
      msg('user', 'kept question'),
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'plain summary' }] },
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque', summary: [] },
    ]);
  });

  it('keeps an encrypted compaction that has its id, without adding the summary text', async () => {
    const compaction = { type: 'compaction', id: 'cmp_1', encrypted_content: 'opaque' };
    const file = writeRollout([line('compacted', { message: 'plain summary', replacement_history: [compaction] })]);
    expect((await readModelVisibleHistory(file)).items).toEqual([compaction]);
  });
});

describe('isInitialContextItem', () => {
  it('flags setup items and keeps conversation items', () => {
    expect(isInitialContextItem(msg('developer', 'x'))).toBe(true);
    expect(isInitialContextItem({ type: 'additional_tools', role: 'developer', tools: [] })).toBe(true);
    expect(isInitialContextItem({ type: 'additional_tools', tools: [] })).toBe(true);
    expect(isInitialContextItem(msg('user', '# AGENTS.md instructions for /workspace'))).toBe(true);
    expect(isInitialContextItem(msg('user', '<user_instructions>x</user_instructions>'))).toBe(true);
    expect(isInitialContextItem(msg('user', 'what is <environment_context>?'))).toBe(false);
    expect(isInitialContextItem(msg('assistant', '<environment_context>'))).toBe(false);
    expect(isInitialContextItem({ type: 'compaction', encrypted_content: 'opaque' })).toBe(false);
  });
});

describe('handoffReason', () => {
  it('trips only past the cap', () => {
    const file = writeRollout(['x'.repeat(2048)]);
    expect(handoffReason(file, 1024)).toContain('MB >');
    expect(handoffReason(file, 4096)).toBeNull();
    expect(handoffReason(null, 1)).toBeNull();
    expect(handoffReason(path.join(tmp, 'missing.jsonl'), 1)).toBeNull();
  });

  it('defaults to 24 MB and honors a positive override', () => {
    expect(codexHandoffBytes({})).toBe(DEFAULT_HANDOFF_BYTES);
    expect(DEFAULT_HANDOFF_BYTES).toBe(24 * 1024 * 1024);
    expect(codexHandoffBytes({ CODEX_TRANSCRIPT_HANDOFF_BYTES: '1000' })).toBe(1000);
    expect(codexHandoffBytes({ CODEX_TRANSCRIPT_HANDOFF_BYTES: '0' })).toBe(DEFAULT_HANDOFF_BYTES);
  });

  it('treats more than twice the hand-off size as unsafe to resume', () => {
    const file = writeRollout(['x'.repeat(2048)]);
    expect(isUnsafeToResume(file, 1000)).toBe(true);
    expect(isUnsafeToResume(file, 1100)).toBe(false);
    expect(isUnsafeToResume(null, 1)).toBe(false);
  });

  it('finds the rollout by thread id', () => {
    const file = writeRollout(['{}']);
    expect(findCodexRolloutPath(tmp, OLD)).toBe(file);
    expect(findCodexRolloutPath(tmp, NEW)).toBeNull();
  });
});

type Script = {
  compaction: 'ok' | 'turn-failed' | 'rejected';
  rollout: string;
};

function scriptedServer(script: Script): { server: AppServer; calls: { method: string; params: any }[] } {
  const calls: { method: string; params: any }[] = [];
  const server = {
    process: {
      stdin: {
        write: (raw: string) => {
          const req = JSON.parse(raw) as { id: number; method: string; params: any };
          calls.push({ method: req.method, params: req.params });
          const respond = (body: Record<string, unknown>) =>
            queueMicrotask(() => {
              const pending = server.pending.get(req.id);
              server.pending.delete(req.id);
              pending?.resolve({ id: req.id, ...body });
            });
          if (req.method === 'thread/compact/start') {
            if (script.compaction === 'rejected') return (respond({ error: { code: -1, message: 'busy' } }), true);
            respond({ result: {} });
            setTimeout(() => {
              const notify = (n: JsonRpcNotification) => {
                for (const h of [...server.notificationHandlers]) h(n);
              };
              notify({ method: 'turn/started', params: { threadId: req.params.threadId, turn: { id: 't' } } });
              if (script.compaction === 'ok')
                fs.appendFileSync(script.rollout, compacted('fresh summary', ['latest question']) + '\n');
              notify({
                method: 'turn/completed',
                params: {
                  threadId: req.params.threadId,
                  turn:
                    script.compaction === 'ok'
                      ? { status: 'completed' }
                      : { status: 'failed', error: { message: 'upstream 500' } },
                },
              });
            }, 5);
          } else if (req.method === 'thread/start') {
            respond({ result: { thread: { id: NEW } } });
          } else {
            respond({ result: {} });
          }
          return true;
        },
      },
      kill: () => true,
    },
    stdoutLines: { close: () => undefined },
    pending: new Map(),
    notificationHandlers: [],
    serverRequestHandlers: [],
    stderrHandlers: [],
    fatalHandlers: [],
  } as unknown as AppServer;
  return { server, calls };
}

const threadParams = { model: 'gpt-test', cwd: '/workspace/agent', developerInstructions: 'current instructions' };

describe('handOffCodexThread', () => {
  it('compacts, then starts a new thread carrying the fresh compaction', async () => {
    const rollout = writeRollout([line('response_item', msg('user', 'old talk')), compacted('stale summary', [])]);
    const { server, calls } = scriptedServer({ compaction: 'ok', rollout });
    const result = await handOffCodexThread(server, {
      threadId: OLD,
      rolloutPath: rollout,
      threadParams,
      timeoutMs: 5_000,
      requireCompaction: true,
    });
    expect(result).toEqual({ threadId: NEW, items: 2, compacted: true });
    expect(calls.map((c) => c.method)).toEqual(['thread/compact/start', 'thread/start', 'thread/inject_items']);
    expect(calls[1].params).toMatchObject(threadParams);
    expect(calls[2].params).toEqual({
      threadId: NEW,
      items: [msg('user', 'latest question'), msg('user', 'fresh summary')],
    });
    expect(fs.readFileSync(rollout, 'utf8')).toContain('old talk');
  });

  it('continues from the last compaction already written when Codex cannot compact', async () => {
    const rollout = writeRollout([
      compacted('earlier summary', ['earlier question']),
      line('response_item', msg('user', 'since then')),
    ]);
    const { server, calls } = scriptedServer({ compaction: 'turn-failed', rollout });
    const result = await handOffCodexThread(server, {
      threadId: OLD,
      rolloutPath: rollout,
      threadParams,
      timeoutMs: 5_000,
      requireCompaction: false,
    });
    expect(result).toEqual({ threadId: NEW, items: 3, compacted: false });
    expect(calls[2].params.items).toEqual([
      msg('user', 'earlier question'),
      msg('user', 'earlier summary'),
      msg('user', 'since then'),
    ]);
  });

  it('continues from the stored compaction without asking Codex to compact', async () => {
    const rollout = writeRollout([compacted('stored summary', ['stored question'])]);
    const { server, calls } = scriptedServer({ compaction: 'ok', rollout });
    const result = await continueFromRollout(server, { threadId: OLD, rolloutPath: rollout, threadParams });
    expect(result).toEqual({ threadId: NEW, items: 2 });
    expect(calls.map((c) => c.method)).toEqual(['thread/start', 'thread/inject_items']);
  });

  it('fails without starting a thread when compaction is required and fails', async () => {
    const rollout = writeRollout([compacted('earlier summary', [])]);
    const { server, calls } = scriptedServer({ compaction: 'rejected', rollout });
    await expect(
      handOffCodexThread(server, {
        threadId: OLD,
        rolloutPath: rollout,
        threadParams,
        timeoutMs: 5_000,
        requireCompaction: true,
      }),
    ).rejects.toThrow(/busy/);
    expect(calls.map((c) => c.method)).toEqual(['thread/compact/start']);
  });

  it('fails without starting a thread when there is no compaction to continue from', async () => {
    const rollout = writeRollout([line('response_item', msg('user', 'never compacted'))]);
    const { server, calls } = scriptedServer({ compaction: 'turn-failed', rollout });
    await expect(
      handOffCodexThread(server, {
        threadId: OLD,
        rolloutPath: rollout,
        threadParams,
        timeoutMs: 5_000,
        requireCompaction: false,
      }),
    ).rejects.toThrow(/no compaction/);
    expect(calls.map((c) => c.method)).toEqual(['thread/compact/start']);
  });
});
