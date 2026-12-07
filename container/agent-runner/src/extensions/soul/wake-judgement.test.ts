import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type { MessageInRow } from '../../core/db/messages-in.js';
import { appendWakeJudgement, parseJudgement, WakeReadCalls, wakeTask } from './wake-judgement.js';

let workspace: string;
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'soul-wake-judgement-'));
});
afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

const row = (id: string, kind: string, content: Record<string, unknown>) =>
  ({ id, kind, content: JSON.stringify(content) }) as unknown as MessageInRow;

const text = (block: unknown) =>
  `id 12, Office, Deadline: no message.\n\n\`\`\`judgement\n${JSON.stringify(block)}\n\`\`\``;

describe('wake judgements', () => {
  it('finds the wake task of a batch, old marker included, and nothing else', () => {
    expect(wakeTask([row('c1', 'chat', { text: 'hi' }), row('w1', 'task', { proactive: 'soul-wake' })])?.id).toBe('w1');
    expect(wakeTask([row('w0', 'task', { proactive: 'mail-wake' })])?.id).toBe('w0');
    expect(wakeTask([row('f1', 'task', { proactive: 'follow-up' })])).toBeNull();
  });

  it('reads the last judgement block and adds the counted calls', () => {
    const calls = [{ tool: 'thread_search', calls: 1, failed: 0 }];
    const result = parseJudgement(
      text({
        decision: 'not-sent',
        reason: 'not-urgent',
        note: '不急，留到摘要',
        basis: [{ kind: 'email', id: 12, label: 'Office, Deadline' }],
        read: { email: 3, 'nmem-thread': 2 },
      }),
      calls,
    );
    expect(result).toEqual({
      judgement: {
        decision: 'not-sent',
        reason: 'not-urgent',
        note: '不急，留到摘要',
        basis: [{ kind: 'email', id: '12', label: 'Office, Deadline' }],
        read: { email: 3, 'nmem-thread': 2 },
        calls,
      },
    });
  });

  it('says why a judgement is missing or unreadable', () => {
    expect(parseJudgement(null, [])).toEqual({ error: 'the turn ended without text' });
    expect(parseJudgement('nothing to say', [])).toEqual({ error: 'no judgement block' });
    expect('error' in parseJudgement('```judgement\n{oops\n```', [])).toBe(true);
    expect('error' in parseJudgement(text({ decision: 'maybe', reason: 'sent', note: 'x' }), [])).toBe(true);
  });

  it('counts context tool calls by bare name and tells whether nmem was read', () => {
    const calls = new WakeReadCalls();
    calls.record({ toolName: 'mcp__nowledge-mem__memory_search', status: 'failure' });
    calls.record({ toolName: 'send_message', status: 'success' });
    expect(calls.triedNmem()).toBe(true);
    calls.reset();
    calls.record({ toolName: 'mcp__nowledge-mem__memory_search', status: 'failure' });
    calls.record({ toolName: 'thread_search', status: 'success' });
    calls.record({ toolName: 'mcp__nanoclaw__search_email', status: 'success' });
    expect(calls.list()).toEqual([
      { tool: 'memory_search', calls: 1, failed: 1 },
      { tool: 'search_email', calls: 1, failed: 0 },
      { tool: 'thread_search', calls: 1, failed: 0 },
    ]);
    calls.reset();
    expect(calls.list()).toEqual([]);
  });

  it('appends one entry per wake to the local day file and drops files past the retention', () => {
    const dir = path.join(workspace, 'wake-judgements');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, '2026-08-01.md'), 'old');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'kept');
    const now = new Date('2026-11-18T16:30:00Z');
    const file = appendWakeJudgement({
      workspace,
      taskId: 'soul-wake-1',
      text: 'told the user.\n',
      now,
      timezone: 'Asia/Shanghai',
    });
    appendWakeJudgement({ workspace, taskId: 'soul-wake-2', text: 'no message.', now, timezone: 'Asia/Shanghai' });
    expect(path.basename(file)).toBe('2026-11-19.md');
    expect(fs.readFileSync(file, 'utf8')).toBe(
      '# Wake judgements 2026-11-19\n\n## 00:30 soul-wake-1\n\ntold the user.\n\n## 00:30 soul-wake-2\n\nno message.\n\n',
    );
    expect(fs.readdirSync(dir).sort()).toEqual(['2026-11-19.md', 'notes.txt']);
  });
});
