import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { freezeSessionDigest } from './run-state.js';
import {
  collectSessionDigest,
  digestMessageText,
  readRunSessionDigest,
  readSessionDigest,
  renderSessionIndex,
  renderThreadMessage,
  writeSessionDigest,
  type NmemCli,
} from './session-digest.js';

const NOW = new Date('2026-10-19T12:00:00.000Z');

interface FakeMessage {
  index: number;
  role: string;
  content: string;
  timestamp: string;
}

function message(index: number, role: string, content: string, timestamp: string): FakeMessage {
  return { index, role, content, timestamp };
}

function fakeNmem(
  threads: Record<string, { source: string; title: string; messages: FakeMessage[] }>,
  order: string[],
) {
  const calls: string[][] = [];
  const cli: NmemCli = async (args) => {
    calls.push(args);
    if (args[1] === 'list') {
      const offset = Number(args[args.indexOf('--offset') + 1]);
      const limit = Number(args[args.indexOf('--limit') + 1]);
      return JSON.stringify({
        threads: order.slice(offset, offset + limit).map((id) => ({
          id,
          source: threads[id].source,
          title: threads[id].title,
          messages: threads[id].messages.length,
        })),
      });
    }
    const thread = threads[args[2]];
    const limit = Number(args[args.indexOf('--limit') + 1]);
    const offset = Number(args[args.indexOf('--offset') + 1]);
    return JSON.stringify({
      id: args[2],
      title: thread.title,
      source: thread.source,
      total_messages: thread.messages.length,
      messages: thread.messages.slice(offset, offset + limit),
    });
  };
  return { cli, calls };
}

const THREADS = {
  'cx-new': {
    source: 'codex',
    title: 'Created this week, idle since',
    messages: [message(0, 'user', 'quick question', '2026-10-01T10:00:00Z')],
  },
  'gem-1': { source: 'gemini', title: 'Other source', messages: [message(0, 'user', 'hi', '2026-10-18T10:00:00Z')] },
  'cc-old': {
    source: 'claude-code',
    title: 'Pinejay merge',
    messages: [
      message(0, 'user', '很早之前的消息', '2026-05-01T10:00:00Z'),
      message(1, 'user', '把三个 PR 合并了', '2026-10-17T10:00:00Z'),
      message(2, 'assistant', '[Used tool: Bash] merge', '2026-10-17T10:01:00Z'),
      message(3, 'assistant', '合并这一步被自动审批拦着，需要你来执行。', '2026-10-17T10:02:00Z'),
      message(4, 'user', 'This session is being continued from a previous conversation.', '2026-10-17T11:00:00Z'),
      message(5, 'user', '不对，我已经授权你合并了', '2026-10-17T11:01:00Z'),
      message(6, 'assistant', '好的，我再试一次。', '2026-10-17T11:02:00Z'),
    ],
  },
};
const ORDER = ['cx-new', 'gem-1', 'cc-old'];

let tmp: string | null = null;
afterEach(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  tmp = null;
});

describe('collectSessionDigest', () => {
  it('finds a long-lived thread active this week and keeps typed user messages, friction and where it stopped', async () => {
    const { cli, calls } = fakeNmem(THREADS, ORDER);
    const { digest, index } = await collectSessionDigest({ now: NOW, cli });

    expect(calls.some((args) => args.includes('gem-1'))).toBe(false);
    expect(digest.threads.map((t) => t.id)).toEqual(['cc-old']);
    expect(index).toEqual({
      'cx-new': { messages: 1, lastAt: '2026-10-01T10:00:00.000Z' },
      'cc-old': { messages: 7, lastAt: '2026-10-17T11:02:00.000Z' },
    });

    const [thread] = digest.threads;
    expect(thread.messageCount).toBe(6);
    expect(thread.messages.map((m) => [m.index, m.role, m.signals])).toEqual([
      [1, 'user', []],
      [3, 'assistant', ['blocked', 'handback']],
      [5, 'user', ['correction']],
    ]);
    expect(thread.lastReply).toBe('好的，我再试一次。');
    expect(digestMessageText(digest, 'cc-old', 3)).toBe('合并这一步被自动审批拦着，需要你来执行。');
    expect(digestMessageText(digest, 'cc-old', 4)).toBeNull();
  });

  it('does not probe a thread whose message count is unchanged since the last collection', async () => {
    const first = fakeNmem(THREADS, ORDER);
    const { index } = await collectSessionDigest({ now: NOW, cli: first.cli });

    const second = fakeNmem(THREADS, ORDER);
    await collectSessionDigest({ now: NOW, cli: second.cli, index });
    const shown = second.calls.filter((args) => args[1] === 'show').map((args) => args[2]);
    expect(shown).toEqual(['cc-old']);
  });

  it('reads the window of a long thread backwards from its end', async () => {
    const messages = Array.from({ length: 1200 }, (_, i) =>
      message(
        i,
        i % 2 === 0 ? 'user' : 'assistant',
        `message ${i}`,
        i < 400 ? '2026-09-01T00:00:00Z' : '2026-10-18T00:00:00Z',
      ),
    );
    const { cli, calls } = fakeNmem({ long: { source: 'nanoclaw', title: 'Channel', messages } }, ['long']);
    const { digest } = await collectSessionDigest({ now: NOW, cli });

    const pages = calls.filter((args) => args[1] === 'show' && args[4] !== '1').map((args) => args[6]);
    expect(pages).toEqual(['700', '200']);
    expect(digest.threads[0].messageCount).toBe(800);
    expect(digest.threads[0].lastReply).toBe('message 1199');
  });
});

describe('session digest cache', () => {
  it('renders citable lines, reports a stale cache as missing, and freezes a copy per run', async () => {
    const { cli } = fakeNmem(THREADS, ORDER);
    const { digest } = await collectSessionDigest({ now: NOW, cli });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-digest-'));
    writeSessionDigest(tmp, digest);

    const fresh = readSessionDigest(tmp, NOW);
    expect('missing' in fresh).toBe(false);
    if ('missing' in fresh) throw new Error('expected a fresh digest');
    const index = renderSessionIndex(fresh);
    expect(index).toContain('`cc-old` (claude-code)');
    expect(index).not.toContain('不对，我已经授权你合并了');
    const thread = fresh.threads.find((t) => t.id === 'cc-old')!;
    const line = renderThreadMessage(
      thread.id,
      thread.messages.find((m) => m.index === 5)!,
    );
    expect(line).toBe('- [cc-old#5] 2026-10-17 user {correction}: 不对，我已经授权你合并了');
    expect(thread.lastReply).toBe('好的，我再试一次。');

    const stale = readSessionDigest(tmp, new Date(NOW.getTime() + 30 * 3600_000));
    expect(stale).toEqual({ missing: expect.stringContaining('30h old') });

    freezeSessionDigest(tmp, '20261019-020000', fresh);
    writeSessionDigest(tmp, { ...digest, threads: [] });
    const frozen = readRunSessionDigest(tmp, '20261019-020000');
    expect('missing' in frozen ? [] : frozen.threads.map((t) => t.id)).toEqual(['cc-old']);
    expect(readRunSessionDigest(tmp, '20261019-030000')).toEqual({
      missing: 'no session digest was frozen for run 20261019-030000',
    });
  });
});
