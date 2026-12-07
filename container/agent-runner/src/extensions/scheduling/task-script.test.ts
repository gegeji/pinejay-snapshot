import fs from 'fs';
import path from 'path';

import { describe, it, expect, afterEach } from 'bun:test';

import { runScript, applyPreTaskScripts } from './task-script.js';
import type { MessageInRow } from '../../core/db/messages-in.js';
import { _resetHeartbeatStreakForTests } from '../../core/db/connection.js';

function taskId(label: string): string {
  return `${label}-${Math.random().toString(36).slice(2, 10)}`;
}

function stagedPath(id: string): string {
  return path.join('/tmp', `task-script-${id}.sh`);
}

function script(...lines: string[]): string {
  return ['#!/bin/bash', ...lines, ''].join('\n');
}

function captureConsoleError(): { restore: () => void; messages: string[] } {
  const messages: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    messages.push(args.map((a) => String(a)).join(' '));
  };
  return {
    messages,
    restore: () => {
      console.error = original;
    },
  };
}

async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const captured = captureConsoleError();
  try {
    return await fn();
  } finally {
    captured.restore();
  }
}

afterEach(() => {
  _resetHeartbeatStreakForTests();
});

describe('runScript', () => {
  it('cancels the whole script group before a child can perform a delayed write', async () => {
    const id = taskId('cancel-group');
    const marker = path.join('/tmp', `${id}.marker`);
    const controller = new AbortController();
    const started = Date.now();
    const running = quietly(() =>
      runScript(script(`(sleep 2; touch '${marker}') &`, 'wait', `echo '{"wakeAgent":true}'`), id, controller.signal),
    );
    setTimeout(() => controller.abort(), 100);
    try {
      expect(await running).toBeNull();
      expect(Date.now() - started).toBeLessThan(1800);
      await new Promise((resolve) => setTimeout(resolve, 2100));
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.existsSync(stagedPath(id))).toBe(false);
    } finally {
      fs.rmSync(marker, { force: true });
    }
  });

  it('parses only the last stdout line, so a script may log freely before its verdict', async () => {
    const id = taskId('last-line');
    const result = await runScript(
      script('echo "checking inbox"', 'echo "3 new items"', `echo '{"wakeAgent":true,"data":{"count":3}}'`),
      id,
    );

    expect(result).toEqual({ wakeAgent: true, data: { count: 3 } });
  });

  it('returns wakeAgent=false verbatim and leaves the gating decision to the caller', async () => {
    const id = taskId('no-wake');
    const result = await runScript(script(`echo '{"wakeAgent":false,"data":{"reason":"nothing new"}}'`), id);

    expect(result).toEqual({ wakeAgent: false, data: { reason: 'nothing new' } });
  });

  it('accepts a result with no data field', async () => {
    const id = taskId('no-data');
    const result = await runScript(script(`echo '{"wakeAgent":true}'`), id);

    expect(result).toEqual({ wakeAgent: true });
  });

  it('returns null when the last line is not JSON', async () => {
    const id = taskId('not-json');
    const result = await quietly(() => runScript(script(`echo '{"wakeAgent":true}'`, 'echo "all done"'), id));

    expect(result).toBeNull();
  });

  it('returns null when wakeAgent is absent or not a boolean', async () => {
    const missing = await quietly(() => runScript(script(`echo '{"data":{"count":1}}'`), taskId('missing-flag')));
    const stringy = await quietly(() => runScript(script(`echo '{"wakeAgent":"true"}'`), taskId('string-flag')));
    const numeric = await quietly(() => runScript(script(`echo '{"wakeAgent":1}'`), taskId('numeric-flag')));

    expect(missing).toBeNull();
    expect(stringy).toBeNull();
    expect(numeric).toBeNull();
  });

  it('returns null for a bare JSON null last line instead of crashing on property access', async () => {
    const id = taskId('json-null');
    const result = await quietly(() => runScript(script('echo null'), id));

    expect(result).toBeNull();
  });

  it('returns null when the script writes nothing to stdout', async () => {
    const id = taskId('silent');
    const result = await quietly(() => runScript(script('true'), id));

    expect(result).toBeNull();
  });

  it('returns null on a non-zero exit even when a valid verdict was printed', async () => {
    const id = taskId('exit-fail');
    const result = await quietly(() => runScript(script(`echo '{"wakeAgent":true,"data":{"count":9}}'`, 'exit 1'), id));

    expect(result).toBeNull();
  });

  it('treats stderr output as diagnostics only, not as failure', async () => {
    const id = taskId('stderr-ok');
    const result = await quietly(() =>
      runScript(script('echo "warning: slow feed" >&2', `echo '{"wakeAgent":true,"data":"ok"}'`), id),
    );

    expect(result).toEqual({ wakeAgent: true, data: 'ok' });
  });

  it('caps a runaway stderr in the log line and tags it with the task id', async () => {
    const id = taskId('stderr-cap');
    const captured = captureConsoleError();
    try {
      await runScript(script(`printf 'x%.0s' $(seq 1 2000) >&2`, `echo '{"wakeAgent":true}'`), id);
    } finally {
      captured.restore();
    }

    const marker = `[${id}] stderr: `;
    const line = captured.messages.find((m) => m.includes(marker));
    expect(line).toBeDefined();
    const payload = line!.slice(line!.indexOf(marker) + marker.length);
    expect(payload).toBe('x'.repeat(500));
  });

  it('passes the runner environment through to the script', async () => {
    const id = taskId('env');
    const key = 'NANOCLAW_TASK_SCRIPT_ENV_PROBE';
    process.env[key] = 'probe-value';
    try {
      const result = await runScript(script(`printf '{"wakeAgent":true,"data":"%s"}\\n' "$${key}"`), id);
      expect(result).toEqual({ wakeAgent: true, data: 'probe-value' });
    } finally {
      delete process.env[key];
    }
  });

  it('returns null instead of throwing when the script cannot be staged', async () => {
    const result = await quietly(() => runScript(script(`echo '{"wakeAgent":true}'`), 'sub/dir'));

    expect(result).toBeNull();
  });

  it('removes the staged script file on both the success and failure paths', async () => {
    const okId = taskId('cleanup-ok');
    await runScript(script(`echo '{"wakeAgent":true}'`), okId);
    expect(fs.existsSync(stagedPath(okId))).toBe(false);

    const failId = taskId('cleanup-fail');
    await quietly(() => runScript(script('exit 3'), failId));
    expect(fs.existsSync(stagedPath(failId))).toBe(false);
  });
});

describe('applyPreTaskScripts', () => {
  function row(overrides: Partial<MessageInRow> & { id: string; content: string }): MessageInRow {
    return {
      seq: 1,
      kind: 'chat',
      timestamp: '2026-07-26T00:00:00Z',
      status: 'pending',
      process_after: null,
      recurrence: null,
      series_id: null,
      tries: 0,
      trigger: 1,
      platform_id: 'tg:1',
      channel_type: 'telegram',
      thread_id: null,
      turn_id: null,
      system_prompt_addendum: null,
      ...overrides,
    };
  }

  it('gates only the task whose script returned null, keeping the rest of the batch', async () => {
    const failing = taskId('gated');
    const messages = [
      row({ id: 'chat-1', content: JSON.stringify({ text: 'hello' }) }),
      row({
        id: failing,
        kind: 'task',
        content: JSON.stringify({ prompt: 'check feed', script: script('exit 1') }),
      }),
      row({ id: 'task-plain', kind: 'task', content: JSON.stringify({ prompt: 'no script here' }) }),
    ];

    const outcome = await quietly(() => applyPreTaskScripts(messages));

    expect(outcome.skipped).toEqual([failing]);
    expect(outcome.keep.map((m) => m.id)).toEqual(['chat-1', 'task-plain']);
  });

  it('gates a task whose script reported wakeAgent=false', async () => {
    const quiet = taskId('quiet');
    const outcome = await quietly(() =>
      applyPreTaskScripts([
        row({
          id: quiet,
          kind: 'task',
          content: JSON.stringify({ prompt: 'check feed', script: script(`echo '{"wakeAgent":false}'`) }),
        }),
      ]),
    );

    expect(outcome.keep).toEqual([]);
    expect(outcome.skipped).toEqual([quiet]);
  });

  it('merges the script data into the task content as scriptOutput when it wakes the agent', async () => {
    const woken = taskId('woken');
    const outcome = await quietly(() =>
      applyPreTaskScripts([
        row({
          id: woken,
          kind: 'task',
          content: JSON.stringify({
            prompt: 'summarize new items',
            script: script(`echo '{"wakeAgent":true,"data":{"items":["a","b"]}}'`),
          }),
        }),
      ]),
    );

    expect(outcome.skipped).toEqual([]);
    expect(outcome.keep).toHaveLength(1);
    const content = JSON.parse(outcome.keep[0]!.content) as Record<string, unknown>;
    expect(content.scriptOutput).toEqual({ items: ['a', 'b'] });
    expect(content.prompt).toBe('summarize new items');
    expect(typeof content.script).toBe('string');
  });

  it('records a null data payload as scriptOutput null rather than omitting the key', async () => {
    const woken = taskId('null-data');
    const outcome = await quietly(() =>
      applyPreTaskScripts([
        row({
          id: woken,
          kind: 'task',
          content: JSON.stringify({ prompt: 'p', script: script(`echo '{"wakeAgent":true}'`) }),
        }),
      ]),
    );

    const content = JSON.parse(outcome.keep[0]!.content) as Record<string, unknown>;
    expect('scriptOutput' in content).toBe(true);
    expect(content.scriptOutput).toBeNull();
  });

  it('gates only the unstageable task instead of failing the whole batch', async () => {
    const unstageable = 'sub/dir-batch';
    const messages = [
      row({ id: 'chat-3', content: JSON.stringify({ text: 'hello' }) }),
      row({
        id: unstageable,
        kind: 'task',
        content: JSON.stringify({ prompt: 'check feed', script: script('true') }),
      }),
    ];

    const outcome = await quietly(() => applyPreTaskScripts(messages));

    expect(outcome.skipped).toEqual([unstageable]);
    expect(outcome.keep.map((m) => m.id)).toEqual(['chat-3']);
  });

  it('passes non-task rows and unparseable task content through untouched', async () => {
    const messages = [
      row({ id: 'chat-2', content: 'not json at all' }),
      row({ id: 'task-broken', kind: 'task', content: 'not json at all' }),
    ];

    const outcome = await applyPreTaskScripts(messages);

    expect(outcome.skipped).toEqual([]);
    expect(outcome.keep).toEqual(messages);
  });
});
