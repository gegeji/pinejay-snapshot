import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  composeContainerExtensions,
  runInputHandlers,
  type ContainerToolWatchdog,
} from '../../shared/container-extensions.js';
import { closeSessionDb, getOutboundDb, initTestSessionDb } from '../../core/db/connection.js';
import { getUndeliveredMessages } from '../../core/db/messages-out.js';
import type { MessageInRow } from '../../core/db/messages-in.js';
import { ensurePendingDir } from '../../core/db/runtime-events-pending.js';
import type { AgentProvider } from '../../shared/providers/types.js';
import { _setRuntimeEventsDirResolverForTests } from '../../core/structured-events.js';
import { InvalidRetrospectiveResultError, type AnalysisInput, type AnalysisOutput } from './analysis.js';
import { retrospectiveContainerExtension } from './container-extension.js';
import { loadConversationWindow, MAX_MESSAGE_CHARS, MAX_WINDOW_MESSAGES, rowText } from './conversation-window.js';
import {
  handleRetrospectiveTrigger,
  parseRetrospectiveTrigger,
  RETROSPECTIVE_CLEANUP_GRACE_MS,
  RETROSPECTIVE_WATCHDOG_TOOL,
  runRetrospective,
  type RetrospectiveReport,
} from './trigger.js';

let db: ReturnType<typeof initTestSessionDb>;
let pendingDir: string;

beforeEach(() => {
  db = initTestSessionDb();
  pendingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'retrospective-events-'));
  ensurePendingDir(pendingDir);
  _setRuntimeEventsDirResolverForTests(() => pendingDir);
});

afterEach(() => {
  _setRuntimeEventsDirResolverForTests(null);
  fs.rmSync(pendingDir, { recursive: true, force: true });
  closeSessionDb();
});

function inbound(seq: number, text: string, opts: { kind?: string; channel?: string | null } = {}): void {
  db.inbound
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, channel_type, content)
       VALUES (?, ?, ?, ?, 'completed', ?, ?)`,
    )
    .run(
      `in-${seq}`,
      seq,
      opts.kind ?? 'chat',
      `2026-10-01T10:00:${String(seq).padStart(2, '0')}Z`,
      opts.channel === undefined ? 'telegram' : opts.channel,
      JSON.stringify({ text }),
    );
}

function outbound(seq: number, text: string, opts: { kind?: string; channel?: string | null } = {}): void {
  db.outbound
    .prepare(`INSERT INTO messages_out (id, seq, timestamp, kind, channel_type, content) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(
      `out-${seq}`,
      seq,
      `2026-10-01T10:00:${String(seq).padStart(2, '0')}Z`,
      opts.kind ?? 'chat',
      opts.channel === undefined ? 'telegram' : opts.channel,
      JSON.stringify({ text }),
    );
}

function triggerRow(content: object, id = 'rt-1'): MessageInRow {
  return {
    id,
    seq: 1000,
    kind: 'review-trigger',
    timestamp: new Date().toISOString(),
    status: 'pending',
    process_after: null,
    recurrence: null,
    series_id: null,
    tries: 0,
    trigger: 1,
    platform_id: null,
    channel_type: null,
    thread_id: null,
    content: JSON.stringify(content),
    turn_id: null,
    system_prompt_addendum: null,
  };
}

function recordingWatchdog(): ContainerToolWatchdog & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    calls,
    setToolInFlight: (tool, ms) => calls.push(['set', tool, ms]),
    clearToolInFlight: () => calls.push(['clear']),
  };
}

const noChange: AnalysisOutput = {
  result: { verdict: 'no_change', reason: '只是一次性纠正', diagnosis: [], suggestions: [] },
};

function reports(): RetrospectiveReport[] {
  return getUndeliveredMessages()
    .filter((m) => m.kind === 'review-report')
    .map((m) => JSON.parse(m.content) as RetrospectiveReport);
}

function ackOf(id: string): string | undefined {
  return (
    getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as
      { status: string } | undefined
  )?.status;
}

describe('conversation window', () => {
  it('reads only real-person chat after fromSeq and up to the snapshot, in seq order', () => {
    inbound(2, 'already analysed');
    outbound(3, 'old reply');
    inbound(4, '以后都用简体回答');
    inbound(6, 'handoff from another agent', { channel: 'agent' });
    outbound(7, '好的', { kind: 'chat' });
    outbound(9, 'to the other agent', { channel: 'agent' });
    inbound(10, 'task row', { kind: 'task' });
    inbound(12, 'legacy row', { channel: null });
    inbound(14, 'after the snapshot');

    const window = loadConversationWindow({ fromSeq: 3, throughSeq: 12 });
    expect(window.messages.map((m) => [m.seq, m.role, m.text])).toEqual([
      [4, 'user', '以后都用简体回答'],
      [7, 'assistant', '好的'],
      [12, 'user', 'legacy row'],
    ]);
    expect(window.messages[0].timestamp).toBe('2026-10-01T10:00:04Z');
    expect(window.analyzedThroughSeq).toBe(12);
  });

  it('keeps the earliest rows after fromSeq when the cap cuts the window, and reports where it stopped', () => {
    for (let seq = 11; seq <= 110; seq += 1) {
      if (seq % 2 === 0) inbound(seq, `user ${seq}`);
      else outbound(seq, `reply ${seq}`);
    }
    inbound(200, 'after the snapshot');
    const window = loadConversationWindow({ fromSeq: 10, throughSeq: 150 });
    expect(window.messages).toHaveLength(MAX_WINDOW_MESSAGES);
    expect(window.messages[0].seq).toBe(11);
    expect(window.messages.at(-1)?.seq).toBe(70);
    expect(window.analyzedThroughSeq).toBe(70);

    const next = loadConversationWindow({ fromSeq: 70, throughSeq: 150 });
    expect(next.messages.map((m) => m.seq)).toEqual(Array.from({ length: 40 }, (_, i) => 71 + i));
    expect(next.analyzedThroughSeq).toBe(150);
  });

  it('is not cut when exactly the cap fits', () => {
    for (let seq = 2; seq <= 2 * MAX_WINDOW_MESSAGES; seq += 2) inbound(seq, `user ${seq}`);
    const window = loadConversationWindow({ fromSeq: 0, throughSeq: 500 });
    expect(window.messages).toHaveLength(MAX_WINDOW_MESSAGES);
    expect(window.analyzedThroughSeq).toBe(500);
  });

  it('falls back to the latest rows when the Host sends no fromSeq', () => {
    for (let seq = 2; seq <= 60; seq += 2) inbound(seq, `user ${seq}`);
    const window = loadConversationWindow({ throughSeq: 1000 });
    expect(window.messages).toHaveLength(20);
    expect(window.messages[0].seq).toBe(22);
    expect(window.messages.at(-1)?.seq).toBe(60);
    expect(window.analyzedThroughSeq).toBe(1000);
  });

  it('truncates long messages to a prefix, so quotes from it stay verbatim substrings', () => {
    inbound(2, 'x'.repeat(MAX_MESSAGE_CHARS + 50));
    const [message] = loadConversationWindow({ fromSeq: 0 }).messages;
    expect(message.text).toHaveLength(MAX_MESSAGE_CHARS);
  });
});

describe('parseRetrospectiveTrigger', () => {
  it('reads the Host fields and drops malformed existing entries', () => {
    const trigger = parseRetrospectiveTrigger(
      triggerRow({
        reviewRunId: 'run-1',
        snapshotSeq: 40,
        fromSeq: 12,
        limits: { timeoutSeconds: 30 },
        focus: ' 语气 ',
        existing: [{ id: 's1', category: 'fact', body: 'b', status: 'active' }, { id: 's2' }],
      }),
    );
    expect(trigger).toEqual({
      reviewRunId: 'run-1',
      snapshotSeq: 40,
      fromSeq: 12,
      timeoutSeconds: 30,
      focus: '语气',
      existing: [{ id: 's1', category: 'fact', body: 'b', status: 'active' }],
    });
  });

  it('anchors a run id to the trigger row for Hosts that did not send one, and ignores retired curator triggers', () => {
    expect(parseRetrospectiveTrigger(triggerRow({}, 'rt-9'))?.reviewRunId).toBe('legacy-review-rt-9');
    expect(parseRetrospectiveTrigger(triggerRow({ mode: 'curator' }))).toBeNull();
  });
});

describe('runRetrospective', () => {
  const base = { reviewRunId: 'run-1', snapshotSeq: 20, fromSeq: 0, timeoutSeconds: 5, existing: [] };
  const deps = { provider: null, watchdog: recordingWatchdog() };

  it('reports the analysis with the snapshot echoed back', async () => {
    inbound(2, 'hi');
    let seen: AnalysisInput | undefined;
    const report = await runRetrospective(base, {
      ...deps,
      provider: { name: 'codex', provider: {} as AgentProvider },
      analyse: async (input) => {
        seen = input;
        return noChange;
      },
    });
    expect(seen?.conversation.map((m) => m.seq)).toEqual([2]);
    expect(report).toEqual({
      reviewRunId: 'run-1',
      ok: true,
      status: 'ok',
      verdict: 'no_change',
      reason: '只是一次性纠正',
      diagnosis: [],
      suggestions: [],
      provider: 'codex',
      triggerSnapshotSeq: 20,
      analyzedThroughSeq: 20,
    });
  });

  it('settles a window without user messages as no_change without calling the model', async () => {
    outbound(3, 'scheduled digest');
    inbound(4, 'handoff', { channel: 'agent' });
    const report = await runRetrospective(base, {
      ...deps,
      analyse: async () => {
        throw new Error('must not be called');
      },
    });
    expect(report).toMatchObject({ ok: true, verdict: 'no_change', suggestions: [], analyzedThroughSeq: 20 });
  });

  it('reports where a capped window stopped, so the Host advances only that far', async () => {
    for (let seq = 2; seq <= 200; seq += 2) inbound(seq, `user ${seq}`);
    let seen: AnalysisInput | undefined;
    const report = await runRetrospective(
      { ...base, snapshotSeq: 200 },
      {
        ...deps,
        analyse: async (input) => {
          seen = input;
          return noChange;
        },
      },
    );
    expect(seen?.conversation).toHaveLength(MAX_WINDOW_MESSAGES);
    expect(report).toMatchObject({ ok: true, triggerSnapshotSeq: 200, analyzedThroughSeq: 2 * MAX_WINDOW_MESSAGES });
  });

  it('classifies an invalid answer, keeping its usage', async () => {
    inbound(2, 'hi');
    const usage = {
      provider: 'codex',
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      costEstimated: true,
      breakdown: [],
      modelId: 'm',
    };
    const report = await runRetrospective(base, {
      ...deps,
      analyse: async () => {
        const err = new InvalidRetrospectiveResultError('bad');
        err.usage = usage;
        throw err;
      },
    });
    expect(report).toMatchObject({
      ok: false,
      status: 'failed',
      verdict: 'failed',
      failureCode: 'invalid_result',
      usage,
    });
  });

  it('times out a provider that never answers', async () => {
    inbound(2, 'hi');
    const report = await runRetrospective(
      { ...base, timeoutSeconds: 0.01 },
      { ...deps, analyse: () => new Promise<AnalysisOutput>(() => {}) },
    );
    expect(report).toMatchObject({ ok: false, status: 'timeout', failureCode: 'timeout', triggerSnapshotSeq: 20 });
  });

  it('fails without a provider', async () => {
    inbound(2, 'hi');
    const report = await runRetrospective(base, deps);
    expect(report).toMatchObject({ ok: false, failureCode: 'provider_error', error: 'no active provider' });
  });
});

describe('handleRetrospectiveTrigger', () => {
  it('declares the trusted watchdog tool for the run and clears it afterwards', async () => {
    inbound(2, 'hi');
    const watchdog = recordingWatchdog();
    await handleRetrospectiveTrigger(triggerRow({ reviewRunId: 'run-1', limits: { timeoutSeconds: 30 } }), {
      provider: null,
      watchdog,
      analyse: async () => noChange,
    });
    expect(watchdog.calls).toEqual([
      ['set', RETROSPECTIVE_WATCHDOG_TOOL, 30_000 + RETROSPECTIVE_CLEANUP_GRACE_MS],
      ['clear'],
    ]);
    expect(reports()).toHaveLength(1);
  });

  it('runs nothing and reports nothing when the deployment disables retrospective', async () => {
    const previous = process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES;
    process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES = 'retrospective';
    try {
      const watchdog = recordingWatchdog();
      await handleRetrospectiveTrigger(triggerRow({ reviewRunId: 'run-1' }), {
        provider: null,
        watchdog,
        analyse: async () => {
          throw new Error('must not be called');
        },
      });
      expect(watchdog.calls).toEqual([]);
      expect(reports()).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES;
      else process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES = previous;
    }
  });
});

describe('retrospective container extension', () => {
  const runtime = composeContainerExtensions([retrospectiveContainerExtension]);
  const chat = { ...triggerRow({}, 'chat-1'), kind: 'chat', content: '{"text":"hi"}' };

  it('takes the trigger out of a turn-start batch, reports and acks it', async () => {
    inbound(2, 'hi');
    const previous = process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES;
    process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES = '';
    try {
      const kept = await runInputHandlers(runtime.input, [triggerRow({ reviewRunId: 'run-1' }), chat], 'turn');
      expect(kept.map((m) => m.id)).toEqual(['chat-1']);
      expect(ackOf('rt-1')).toBe('completed');
      expect(reports()).toMatchObject([{ reviewRunId: 'run-1', ok: false, failureCode: 'provider_error' }]);
    } finally {
      if (previous === undefined) delete process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES;
      else process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES = previous;
    }
  });

  it('leaves a trigger that arrives mid-turn for the next turn', async () => {
    const batch = [triggerRow({ reviewRunId: 'run-1' }), chat];
    const kept = await runInputHandlers(runtime.input, batch, 'follow-up');
    expect(kept).toEqual(batch);
    expect(ackOf('rt-1')).toBeUndefined();
    expect(reports()).toEqual([]);
  });

  it('acks a trigger without running it when the deployment disables retrospective', async () => {
    const previous = process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES;
    process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES = 'retrospective';
    try {
      const kept = await runInputHandlers(runtime.input, [triggerRow({ reviewRunId: 'run-1' })], 'turn');
      expect(kept).toEqual([]);
      expect(ackOf('rt-1')).toBe('completed');
      expect(reports()).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES;
      else process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES = previous;
    }
  });
});

describe('rowText', () => {
  it.each([
    ['{"text":"你好"}', '你好'],
    ['{"text":""}', ''],
    ['{"text":5}', '{"text":5}'],
    ['{"sender":"a"}', '{"sender":"a"}'],
    ['plain words', 'plain words'],
    ['null', 'null'],
    ['"quoted"', '"quoted"'],
  ])('reads %s as %s', (content, text) => {
    expect(rowText(content)).toBe(text);
  });
});
