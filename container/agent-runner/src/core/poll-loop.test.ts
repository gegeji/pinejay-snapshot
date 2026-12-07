import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import fs from 'fs';
import path from 'path';
import os from 'os';

import {
  initTestSessionDb,
  closeSessionDb,
  clearStaleProcessingAcks,
  getInboundDb,
  getOutboundDb,
} from './db/connection.js';
import { getPendingMessages, markCompleted } from './db/messages-in.js';
import { getUndeliveredMessages, writeMessageOut } from './db/messages-out.js';
import {
  getContinuation,
  getSkillManifestFingerprint,
  rememberContinuationForResume,
  setContinuation,
} from './db/session-state.js';
import { getCurrentTurn, type CurrentTurnState } from './db/current-turn.js';
import { formatMessages, extractRouting } from './formatter.js';
import { MockProvider } from '../shared/providers/mock.js';
import { ToolGuardStartupError } from '../shared/providers/types.js';
import { toolGuardStartupNotice } from './result-dispatch.js';
import { TURN_CRASH_MAX_TRIES } from '@shared/runtime-event-kinds.js';
import {
  runPollLoop,
  currentTurnForBatch,
  _testOnly_shouldSuppressResultText,
  _testOnly_splitDeferredDedicatedTurn,
  _testOnly_turnOutcomeObservers,
  shouldIdleExit,
  IDLE_EXIT_MS,
  deliverGeneratedImage,
} from './poll-loop.js';
import { handleIngestFailure } from '../extensions/chronicle/chronicle-ingest-step.js';
import { ensurePendingDir } from './db/runtime-events-pending.js';
import {
  _testOnly_shouldDeferFollowUpsForDedicatedTurn,
  _testOnly_shouldDeferFollowUpsToFreshTurn,
} from './turn-admission.js';
import { runBeforeAgentStart } from '../shared/agent-hooks.js';
import { composeContainerExtensions } from '../shared/container-extensions.js';
import { currentTurnAnnotations } from './current-turn-batch.js';
import { learningContainerExtension } from '../extensions/learning/container-extension.js';
import { _setRuntimeEventsDirResolverForTests } from './structured-events.js';
import { initTestRuntimeContext, clearTestRuntimeContext } from './runtime-context.js';
import type { MessageInRow } from './db/messages-in.js';
import type { AgentProvider, AgentQuery, ProviderEvent, QueryInput } from '../shared/providers/types.js';

function reportToolCall(input: QueryInput, toolName: string, args: unknown): Promise<void> {
  const at = new Date().toISOString();
  return (
    input.neutralEvents?.emit({
      type: 'tool_execution_end',
      turnId: input.turnId ?? null,
      provider: 'test',
      at,
      toolCallId: `${toolName}-${at}`,
      toolName,
      input: args,
      output: null,
      status: 'success',
      startedAt: at,
    }) ?? Promise.resolve()
  );
}

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: condition not met within timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function scriptedProvider(events: ProviderEvent[]): AgentProvider {
  return {
    supportsNativeSlashCommands: false,
    isSessionInvalid: () => false,
    query(): AgentQuery {
      async function* stream(): AsyncGenerator<ProviderEvent> {
        for (const event of events) yield event;
      }
      return { push() {}, end() {}, abort() {}, events: stream() };
    },
  };
}

function resultProvider(finalText: string): AgentProvider {
  return scriptedProvider([
    { type: 'init', continuation: 'scripted-session' },
    { type: 'result', text: finalText },
  ]);
}

const CAPTURE_PLATFORM_ID = 'inject-test:11111111-2222-4333-8444-555555555555';

function insertCaptureChat(id: string, text: string): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, content)
       VALUES (?, 'chat', datetime('now'), 'pending', ?, 'nanoclaw-test-capture', NULL, ?)`,
    )
    .run(id, CAPTURE_PLATFORM_ID, JSON.stringify({ sender: 'Wen', text }));
}

function insertRoutedChat(id: string, content: object, kind = 'chat'): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, content)
       VALUES (?, ?, datetime('now'), 'pending', 'tg-chat', 'telegram', 'tg-thread', ?)`,
    )
    .run(id, kind, JSON.stringify(content));
}

function failureNoticeRows(): Array<{ content: string }> {
  return getOutboundDb()
    .prepare(`SELECT content FROM messages_out WHERE content LIKE '%本轮未能生成回复%'`)
    .all() as Array<{ content: string }>;
}

function readStructuredEvents(dir: string): Array<{
  kind: string;
  severity: string;
  summary: string;
  detail: Record<string, unknown>;
}> {
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as Record<string, unknown>)
    .map((row) => ({
      kind: String(row.kind),
      severity: String(row.severity),
      summary: String(row.summary),
      detail: JSON.parse(String(row.detail_json)) as Record<string, unknown>,
    }));
}

let testCwd = '';

beforeEach(() => {
  initTestSessionDb();
  testCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-loop-test-cwd-'));
});

afterEach(() => {
  closeSessionDb();
  if (testCwd) fs.rmSync(testCwd, { recursive: true, force: true });
  testCwd = '';
});

describe('deliverGeneratedImage', () => {
  it('copies the provider image into the outbox and writes a routed file message', () => {
    const sourcePath = path.join(testCwd, 'native-image.png');
    const sourceBytes = Buffer.from('native-codex-image');
    fs.writeFileSync(sourcePath, sourceBytes);
    const outboxRoot = path.join(testCwd, 'outbox');

    const id = deliverGeneratedImage(
      { type: 'generated-image', path: sourcePath, filename: 'ceramic-hero.png' },
      {
        platformId: 'telegram:-1000000000001',
        channelType: 'telegram',
        threadId: 'topic-7',
        inReplyTo: 'message-772',
      },
      outboxRoot,
    );

    expect(fs.readFileSync(path.join(outboxRoot, id, 'ceramic-hero.png'))).toEqual(sourceBytes);
    const row = getUndeliveredMessages().find((message) => message.id === id);
    expect(row).toMatchObject({
      in_reply_to: 'message-772',
      platform_id: 'telegram:-1000000000001',
      channel_type: 'telegram',
      thread_id: 'topic-7',
      kind: 'chat',
    });
    expect(JSON.parse(row?.content ?? '{}')).toEqual({ text: '', files: ['ceramic-hero.png'] });
  });
});

describe('shouldIdleExit', () => {
  it.each([
    ['past the threshold', 100_000, 100_000 - IDLE_EXIT_MS - 1, IDLE_EXIT_MS, true],
    ['exactly at the threshold', 100_000, 100_000 - IDLE_EXIT_MS, IDLE_EXIT_MS, false],
    ['well under the threshold', 100_000, 100_000 - 60_000, IDLE_EXIT_MS, false],
    ['disabled by zero', 1_000_000_000, 0, 0, false],
    ['disabled by a negative value', 1_000_000_000, 0, -1, false],
  ])('%s', (_label, now, lastActivity, threshold, expected) => {
    expect(shouldIdleExit(now, lastActivity, threshold)).toBe(expected);
  });
});

async function learningAnchor(batch: MessageInRow[]) {
  const runtime = composeContainerExtensions([learningContainerExtension]);
  const routing = { platformId: null, channelType: null, threadId: null, inReplyTo: null };
  const outcome = await runBeforeAgentStart(runtime.beforeAgentStart, { batch, routing }, () => undefined);
  return currentTurnAnnotations(outcome.decision === 'continue' ? outcome.annotations : {});
}

describe('currentTurnForBatch', () => {
  function row(id: string, kind: string, trigger: 0 | 1, seriesId: string | null = null): MessageInRow {
    return {
      id,
      seq: 1,
      kind,
      timestamp: '2026-07-16T00:00:00Z',
      status: 'pending',
      process_after: null,
      recurrence: null,
      series_id: seriesId,
      tries: 0,
      trigger,
      platform_id: null,
      channel_type: null,
      thread_id: null,
      content: '{}',
      turn_id: null,
      system_prompt_addendum: null,
    };
  }

  it('attributes one wake-eligible task while ignoring accumulated context', () => {
    expect(
      currentTurnForBatch(
        [row('context-1', 'chat', 0), row('task-1', 'task', 1, 'series-1')],
        'session-1',
        'turn-1',
        '2026-07-16T00:00:00Z',
      ),
    ).toMatchObject({
      classification: 'task',
      taskId: 'task-1',
      seriesId: 'series-1',
      inReplyTo: 'task-1',
    });
  });

  it('uses the unique waking chat as inReplyTo instead of the oldest context row', () => {
    expect(
      currentTurnForBatch(
        [row('context-old', 'chat', 0), row('chat-new', 'chat', 1)],
        'session-1',
        'turn-1',
        '2026-07-16T00:00:00Z',
      ).inReplyTo,
    ).toBe('chat-new');
  });

  it('marks multiple wake identities ambiguous rather than taking the first task', () => {
    expect(
      currentTurnForBatch(
        [row('task-1', 'task', 1, 'series-1'), row('task-2', 'task', 1, 'series-2')],
        'session-1',
        'turn-1',
        '2026-07-16T00:00:00Z',
      ),
    ).toEqual({
      classification: 'ambiguous',
      sessionId: 'session-1',
      turnId: 'turn-1',
      taskIds: ['task-1', 'task-2'],
      contributorIds: ['task-1', 'task-2'],
      startedAt: '2026-07-16T00:00:00Z',
    });
  });

  it('keeps a learner anchor on an ambiguous batch of chat messages', async () => {
    const batch = [row('chat-1', 'chat', 1), row('chat-2', 'chat-sdk', 1)];
    const turn = currentTurnForBatch(batch, 'session-1', 'turn-1', '2026-07-16T00:00:00Z', await learningAnchor(batch));
    expect(turn.classification).toBe('ambiguous');
    expect(turn.inReplyTo).toBeUndefined();
    expect(turn.learningAnchorId).toBe('chat-2');
  });

  it('anchors a single chat turn to its own waking row', async () => {
    const batch = [row('context-old', 'chat', 0), row('chat-new', 'chat', 1)];
    expect(
      currentTurnForBatch(batch, 'session-1', 'turn-1', '2026-07-16T00:00:00Z', await learningAnchor(batch))
        .learningAnchorId,
    ).toBe('chat-new');
  });

  it('gives a task-owned turn no learner anchor', async () => {
    const batch = [row('task-1', 'task', 1, 'series-1')];
    expect(
      currentTurnForBatch(batch, 'session-1', 'turn-1', '2026-07-16T00:00:00Z', await learningAnchor(batch))
        .learningAnchorId,
    ).toBeUndefined();
  });

  it('skips a task row when picking the learner anchor of a mixed batch', async () => {
    const batch = [row('chat-1', 'chat', 1), row('task-1', 'task', 1, 'series-1')];
    expect(
      currentTurnForBatch(batch, 'session-1', 'turn-1', '2026-07-16T00:00:00Z', await learningAnchor(batch))
        .learningAnchorId,
    ).toBe('chat-1');
  });
});

function insertMessage(
  id: string,
  kind: string,
  content: object,
  opts?: { processAfter?: string; trigger?: 0 | 1; onWake?: 0 | 1 },
) {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, process_after, trigger, on_wake, content)
     VALUES (?, ?, datetime('now'), 'pending', ?, ?, ?, ?)`,
    )
    .run(id, kind, opts?.processAfter ?? null, opts?.trigger ?? 1, opts?.onWake ?? 0, JSON.stringify(content));
}

describe('current_turn poll-loop lifecycle', () => {
  it('asks the provider for a tool-less turn when the group has no tool access', async () => {
    const stop = new AbortController();
    const profiles: Array<string | undefined> = [];
    const provider: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(input): AgentQuery {
        profiles.push(input.executionProfile);
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            try {
              yield { type: 'init', continuation: 'guest-turn' };
              yield { type: 'result', text: 'hello' };
            } finally {
              stop.abort();
            }
          },
        };
        return { push() {}, end() {}, events, abort() {} };
      },
    };
    insertMessage('task-guest', 'task', { prompt: 'say hello' });
    try {
      await runPollLoop({
        provider,
        providerName: 'guest-test',
        cwd: testCwd,
        stopSignal: stop.signal,
        executionProfile: 'review',
      });
      expect(profiles).toEqual(['review']);
    } finally {
      stop.abort();
    }
  });

  it('publishes the task before provider startup and resets to no-turn after completion', async () => {
    let observedAtProviderStart: CurrentTurnState | undefined;
    const stop = new AbortController();
    const provider: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(): AgentQuery {
        observedAtProviderStart = getCurrentTurn();
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            try {
              yield { type: 'init', continuation: 'current-turn-lifecycle' };
              yield { type: 'result', text: 'done' };
            } finally {
              stop.abort();
            }
          },
        };
        return { push() {}, end() {}, events, abort() {} };
      },
    };
    insertMessage('task-current-turn', 'task', { prompt: 'inspect turn context' });

    try {
      await runPollLoop({ provider, providerName: 'current-turn-test', cwd: testCwd, stopSignal: stop.signal });

      expect(ackStatusOf('task-current-turn')).toBe('completed');
      expect(observedAtProviderStart).toMatchObject({
        classification: 'task',
        taskId: 'task-current-turn',
        inReplyTo: 'task-current-turn',
      });
      expect(getCurrentTurn()).toMatchObject({ classification: 'no-turn' });
    } finally {
      stop.abort();
    }
  });

  it('cancels only the matching active task after its query exits', async () => {
    initTestRuntimeContext({ agentGroupId: 'g1', sessionId: 's-cancel', incarnationId: 'i-cancel' });
    const stop = new AbortController();
    let aborts = 0;
    let release: (() => void) | undefined;
    const provider: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(): AgentQuery {
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: 'c' };
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          },
        };
        return {
          push() {},
          end() {},
          events,
          abort() {
            aborts++;
            release?.();
          },
        };
      },
    };
    insertMessage('task-cancel', 'task', { prompt: 'slow task' });
    const loop = runPollLoop({
      provider,
      providerName: 'cancel-test',
      cwd: path.join(testCwd, 'cwd'),
      stopSignal: stop.signal,
    });
    await waitFor(() => getCurrentTurn()?.taskId === 'task-cancel');
    fs.writeFileSync(
      path.join(testCwd, '.host-task-cancel.json'),
      JSON.stringify({ requestId: 'r1', sessionId: 's-cancel', incarnationId: 'i-cancel', taskId: 'task-cancel' }),
    );
    await waitFor(() => aborts === 1);
    stop.abort();
    await loop;
    const ack = getOutboundDb().prepare("SELECT value FROM session_state WHERE key='host_task_cancel_ack'").get() as {
      value: string;
    };
    expect(JSON.parse(ack.value)).toMatchObject({ requestId: 'r1', taskId: 'task-cancel', result: 'cancelled' });
  });

  it('publishes and cancels a pre-task script before starting the provider', async () => {
    initTestRuntimeContext({ agentGroupId: 'g1', sessionId: 's-script-cancel', incarnationId: 'i-script-cancel' });
    const stop = new AbortController();
    let providerCalls = 0;
    const provider: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(): AgentQuery {
        providerCalls++;
        throw new Error('cancelled script must not start provider');
      },
    };
    insertMessage('script-cancel', 'task', {
      prompt: 'should not run',
      script: 'sleep 10\necho \'{"wakeAgent":true}\'',
    });
    const loop = runPollLoop({
      provider,
      providerName: 'script-cancel-test',
      cwd: path.join(testCwd, 'cwd'),
      stopSignal: stop.signal,
    });
    try {
      await waitFor(() => getCurrentTurn()?.taskId === 'script-cancel');
      fs.writeFileSync(
        path.join(testCwd, '.host-task-cancel.json'),
        JSON.stringify({
          requestId: 'script-r1',
          sessionId: 's-script-cancel',
          incarnationId: 'i-script-cancel',
          taskId: 'script-cancel',
        }),
      );
      await waitFor(() => ackStatusOf('script-cancel') === 'completed');
      const ack = getOutboundDb().prepare("SELECT value FROM session_state WHERE key='host_task_cancel_ack'").get() as {
        value: string;
      };
      expect(JSON.parse(ack.value)).toMatchObject({ requestId: 'script-r1', result: 'cancelled' });
      expect(providerCalls).toBe(0);
      expect(getCurrentTurn()?.classification).toBe('no-turn');
    } finally {
      stop.abort();
      await loop;
    }
  });
});

describe('retired review-verification-trigger', () => {
  it('acknowledges a stale trigger from an older Host without a provider turn or any outbound row', async () => {
    const inputs: QueryInput[] = [];
    const stop = new AbortController();
    const provider: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(input): AgentQuery {
        inputs.push(input);
        async function* events(): AsyncGenerator<ProviderEvent> {
          yield { type: 'result', text: 'unexpected turn' };
        }
        return { push() {}, end() {}, abort() {}, events: events() };
      },
    };
    insertMessage('review-verify-trigger-1', 'review-verification-trigger', {
      reviewRunId: 'review-run-1',
      changeId: 'review-change-1',
      probe: { message: 'Reply in prose.', expect: { kind: 'exact', value: 'prose reply' } },
    });

    const loop = runPollLoop({ provider, providerName: 'codex', cwd: testCwd, stopSignal: stop.signal });
    await waitFor(() => ackStatusOf('review-verify-trigger-1') === 'completed');
    stop.abort();
    await loop;

    expect(inputs).toHaveLength(0);
    expect(getUndeliveredMessages()).toEqual([]);
  });
});

describe('turn-end observers', () => {
  it('complete the trace before recording usage', () => {
    expect(_testOnly_turnOutcomeObservers.map((observer) => observer.name)).toEqual([
      'completeTrace',
      'enqueueUsageRecord',
    ]);
  });
});

describe('formatter', () => {
  it('should format webhook messages', () => {
    insertMessage('m1', 'webhook', { source: 'github', event: 'push', payload: { ref: 'main' } });
    const messages = getPendingMessages();
    const prompt = formatMessages(messages);
    expect(prompt).toContain('[WEBHOOK: github/push]');
  });

  it('should format webhook messages with a rendered string payload (route prompt template) verbatim, not re-JSON-dumped', () => {
    insertMessage('m1', 'webhook', {
      source: 'github',
      event: 'push',
      payload: 'New push to main by alice',
    });
    const messages = getPendingMessages();
    const prompt = formatMessages(messages);
    expect(prompt).toContain('[WEBHOOK: github/push]');
    expect(prompt).toContain('New push to main by alice');
    expect(prompt).not.toContain('"New push to main by alice"');
  });

  it('should format system messages', () => {
    insertMessage('m1', 'system', { action: 'register_group', status: 'success', result: { id: 'ag-1' } });
    const messages = getPendingMessages();
    const prompt = formatMessages(messages);
    expect(prompt).toContain('[SYSTEM RESPONSE]');
    expect(prompt).toContain('register_group');
  });

  it('should handle mixed kinds', () => {
    insertMessage('m1', 'chat', { sender: 'John', text: 'Hello' });
    insertMessage('m2', 'system', { action: 'test', status: 'ok', result: null });
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).toContain('sender="John"');
    expect(prompt).toContain('[SYSTEM RESPONSE]');
  });
});

describe('accumulate gate (trigger column)', () => {
  it('starts no turn for trigger=0 rows, which then ride along with the next waking row', async () => {
    const prompts: string[] = [];
    const provider: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(input): AgentQuery {
        prompts.push(input.prompt);
        async function* events(): AsyncGenerator<ProviderEvent> {
          yield { type: 'init', continuation: 'accumulate-session' };
          yield { type: 'result', text: 'done' };
        }
        return { push() {}, end() {}, abort() {}, events: events() };
      },
    };
    insertMessage('context-only', 'chat', { sender: 'A', text: 'earlier chatter' }, { trigger: 0 });
    const stop = new AbortController();
    const loop = runPollLoop({ provider, providerName: 'accumulate-test', cwd: testCwd, stopSignal: stop.signal });
    try {
      await new Promise((r) => setTimeout(r, 1_200));
      expect(prompts).toEqual([]);
      expect(ackStatusOf('context-only')).toBeUndefined();

      insertMessage('waker', 'chat', { sender: 'B', text: 'the real mention' }, { trigger: 1 });
      await waitFor(() => ackStatusOf('waker') === 'completed');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain('earlier chatter');
      expect(prompts[0]).toContain('the real mention');
      expect(ackStatusOf('context-only')).toBe('completed');
    } finally {
      stop.abort();
      await loop;
    }
  });

  it('getPendingMessages returns both trigger=0 and trigger=1 rows', () => {
    insertMessage('m1', 'chat', { sender: 'A', text: 'chit chat' }, { trigger: 0 });
    insertMessage('m2', 'chat', { sender: 'B', text: 'actual mention' }, { trigger: 1 });
    const messages = getPendingMessages();
    expect(messages).toHaveLength(2);
    const byId = Object.fromEntries(messages.map((m) => [m.id, m]));
    expect(byId.m1.trigger).toBe(0);
    expect(byId.m2.trigger).toBe(1);
  });

  it('trigger column defaults to 1 for legacy inserts without explicit value', () => {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, content)
         VALUES ('m1', 'chat', datetime('now'), 'pending', '{"text":"hi"}')`,
      )
      .run();
    const [msg] = getPendingMessages();
    expect(msg.trigger).toBe(1);
  });
});

describe('on_wake filtering', () => {
  it('first poll returns on_wake=1 messages', () => {
    insertMessage('m1', 'chat', { sender: 'system', text: 'Resuming.' }, { onWake: 1 });
    const messages = getPendingMessages(true);
    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBe('m1');
  });

  it('subsequent polls skip on_wake=1 messages', () => {
    insertMessage('m1', 'chat', { sender: 'system', text: 'Resuming.' }, { onWake: 1 });
    const messages = getPendingMessages(false);
    expect(messages).toHaveLength(0);
  });

  it('normal messages returned regardless of isFirstPoll', () => {
    insertMessage('m1', 'chat', { sender: 'A', text: 'hello' });
    expect(getPendingMessages(true)).toHaveLength(1);

    markCompleted(['m1']);
    insertMessage('m2', 'chat', { sender: 'A', text: 'hello again' });
    expect(getPendingMessages(false)).toHaveLength(1);
  });

  it('mixed batch: first poll returns both normal and on_wake messages', () => {
    insertMessage('m1', 'chat', { sender: 'A', text: 'user msg' });
    insertMessage('m2', 'chat', { sender: 'system', text: 'Resuming.' }, { onWake: 1 });
    const messages = getPendingMessages(true);
    expect(messages).toHaveLength(2);
    expect(messages.map((m) => m.id).sort()).toEqual(['m1', 'm2']);
  });

  it('mixed batch: subsequent poll returns only normal messages', () => {
    insertMessage('m1', 'chat', { sender: 'A', text: 'user msg' });
    insertMessage('m2', 'chat', { sender: 'system', text: 'Resuming.' }, { onWake: 1 });
    const messages = getPendingMessages(false);
    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBe('m1');
  });

  it('on_wake defaults to 0 for inserts without explicit value', () => {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, content)
         VALUES ('m1', 'chat', datetime('now'), 'pending', '{"text":"hi"}')`,
      )
      .run();
    expect(getPendingMessages(false)).toHaveLength(1);
  });
});

describe('turn_id column on MessageInRow', () => {
  it('is null by default', () => {
    insertMessage('m1', 'chat', { sender: 'User', text: 'hello' });
    const messages = getPendingMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0].turn_id).toBeNull();
  });

  it('is readable from getPendingMessages() when set', () => {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, trigger, content, turn_id)
         VALUES ('m1', 'chat', datetime('now'), 'pending', 1, '{"sender":"User","text":"hi"}', 'turn-abc-123')`,
      )
      .run();
    const messages = getPendingMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0].turn_id).toBe('turn-abc-123');
  });
});

describe('routing', () => {
  it('should extract routing from messages', () => {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, content)
       VALUES ('m1', 'chat', datetime('now'), 'pending', 'chan-123', 'discord', 'thread-456', '{"text":"hi"}')`,
      )
      .run();

    const messages = getPendingMessages();
    const routing = extractRouting(messages);
    expect(routing.platformId).toBe('chan-123');
    expect(routing.channelType).toBe('discord');
    expect(routing.threadId).toBe('thread-456');
    expect(routing.inReplyTo).toBe('m1');
  });

  it('addresses the reply to the waker, not the accumulated context row', () => {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, trigger, content)
       VALUES ('ctx-a', 'chat', datetime('now', '-60 seconds'), 'pending', 'telegram:-100AAA', 'telegram', NULL, 0, '{"text":"group A chatter"}')`,
      )
      .run();
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, trigger, content)
       VALUES ('wake-b', 'chat', datetime('now'), 'pending', 'telegram:-100BBB', 'telegram', 'telegram:-100BBB:7', 1, '{"text":"@bot 在吗"}')`,
      )
      .run();

    const routing = extractRouting(getPendingMessages());
    expect(routing.platformId).toBe('telegram:-100BBB');
    expect(routing.threadId).toBe('telegram:-100BBB:7');
    expect(routing.inReplyTo).toBe('wake-b');
  });

  it('falls back to the newest row when no single waker owns the batch', () => {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, trigger, content)
       VALUES ('ctx-1', 'chat', datetime('now', '-60 seconds'), 'pending', 'telegram:-100AAA', 'telegram', NULL, 0, '{"text":"older"}')`,
      )
      .run();
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, trigger, content)
       VALUES ('ctx-2', 'chat', datetime('now'), 'pending', 'telegram:-100CCC', 'telegram', NULL, 0, '{"text":"newer"}')`,
      )
      .run();

    const routing = extractRouting(getPendingMessages());
    expect(routing.platformId).toBe('telegram:-100CCC');
    expect(routing.inReplyTo).toBe('ctx-2');
  });
});

describe('follow-up poll corruption streak', () => {
  it('exits for corruption raised by a write later in the tick, not only by the inbound read', async () => {
    const outbound = getOutboundDb();
    let poisoned = false;
    function poisonAcks(): void {
      poisoned = true;
      outbound.exec(`
        ALTER TABLE processing_ack RENAME TO processing_ack_saved;
        CREATE TABLE processing_ack (
          message_id     TEXT PRIMARY KEY,
          status         TEXT NOT NULL,
          status_changed TEXT NOT NULL,
          incarnation_id TEXT,
          crash_classification TEXT,
          crash_message  TEXT,
          CONSTRAINT "database disk image is malformed" CHECK (0)
        );
      `);
    }
    function healAcks(): void {
      outbound.exec(`
        DROP TABLE processing_ack;
        ALTER TABLE processing_ack_saved RENAME TO processing_ack;
      `);
    }

    const exitCodes: number[] = [];
    const realExit = process.exit;
    (process as { exit: unknown }).exit = (code?: number) => {
      exitCodes.push(code ?? 0);
    };

    let releaseTurn = (): void => {};
    const turnHeld = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const provider: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(): AgentQuery {
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: 'corruption-streak' };
            await turnHeld;
            yield { type: 'result', text: 'turn over' };
          },
        };
        return { push() {}, end() {}, events, abort() {} };
      },
    };

    const stop = new AbortController();
    const loop = runPollLoop({
      provider,
      providerName: 'corruption-streak-test',
      cwd: testCwd,
      stopSignal: stop.signal,
    });

    try {
      insertMessage('chat-holds-turn', 'chat', { sender: 'User', text: 'hold the turn open' });
      await waitFor(() => ackStatusOf('chat-holds-turn') === 'processing');

      poisonAcks();
      getInboundDb()
        .prepare(
          `INSERT INTO messages_in (id, kind, timestamp, status, content)
           VALUES ('stale-trigger-1', 'review-verification-trigger', datetime('now'), 'pending', '{"reviewRunId":"nobody-waiting"}')`,
        )
        .run();

      await waitFor(() => exitCodes.length > 0, 20_000);
      expect(exitCodes).toEqual([75]);
    } finally {
      if (poisoned) healAcks();
      releaseTurn();
      stop.abort();
      try {
        await loop;
      } finally {
        (process as { exit: unknown }).exit = realExit;
      }
    }
  }, 30_000);
});

describe('command acknowledgements are addressed per message, not per batch', () => {
  it('delivers the /clear confirmation into the topic the command came from', async () => {
    const stop = new AbortController();
    const loop = runPollLoop({
      provider: new MockProvider({}, () => 'answering group B'),
      providerName: 'clear-routing-test',
      cwd: testCwd,
      stopSignal: stop.signal,
    });

    try {
      getInboundDb()
        .prepare(
          `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, trigger, content)
           VALUES ('clear-a', 'chat', datetime('now', '-5 seconds'), 'pending', 'telegram:-100AAA', 'telegram', 'telegram:-100AAA:3', 1, '{"text":"/clear"}')`,
        )
        .run();
      getInboundDb()
        .prepare(
          `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, trigger, content)
           VALUES ('chat-b', 'chat', datetime('now'), 'pending', 'telegram:-100BBB', 'telegram', 'telegram:-100BBB:9', 1, '{"text":"@bot 在吗"}')`,
        )
        .run();

      await waitFor(() => ackStatusOf('clear-a') === 'completed');
      const cleared = getUndeliveredMessages().find((row) => JSON.parse(row.content).text === 'Session cleared.');
      expect(cleared).toMatchObject({
        in_reply_to: 'clear-a',
        platform_id: 'telegram:-100AAA',
        channel_type: 'telegram',
        thread_id: 'telegram:-100AAA:3',
      });
    } finally {
      stop.abort();
      await loop;
    }
  });
});

describe('origin metadata (from= attribute)', () => {
  function seedDestination(name: string, channelType: string, platformId: string): void {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES (?, ?, 'channel', ?, ?, NULL)`,
      )
      .run(name, name, channelType, platformId);
  }

  function insertWithRouting(
    id: string,
    kind: string,
    content: object,
    channelType: string | null,
    platformId: string | null,
  ): void {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, content)
         VALUES (?, ?, datetime('now'), 'pending', ?, ?, ?)`,
      )
      .run(id, kind, platformId, channelType, JSON.stringify(content));
  }

  it('chat message includes from= when destination matches', () => {
    seedDestination('discord-main', 'discord', 'chan-1');
    insertWithRouting('m1', 'chat', { sender: 'Alice', text: 'hi' }, 'discord', 'chan-1');
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).toContain('from="discord-main"');
  });

  it('chat message falls back to raw routing when no destination matches', () => {
    insertWithRouting('m1', 'chat', { sender: 'Alice', text: 'hi' }, 'telegram', 'chat-999');
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).toContain('from="unknown:telegram:chat-999"');
  });

  it('chat message omits from= when routing is null', () => {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, content)
         VALUES ('m1', 'chat', datetime('now'), 'pending', ?)`,
      )
      .run(JSON.stringify({ sender: 'Alice', text: 'hi' }));
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).not.toContain('from=');
  });

  it('task message is formatted without from=', () => {
    seedDestination('slack-ops', 'slack', 'C-OPS');
    insertWithRouting('t1', 'task', { prompt: 'check status' }, 'slack', 'C-OPS');
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).toContain('[SCHEDULED TASK]');
    expect(prompt).not.toContain('from="slack-ops"');
  });

  it('webhook message is formatted without from=', () => {
    seedDestination('github-ch', 'github', 'repo-1');
    insertWithRouting('w1', 'webhook', { source: 'github', event: 'push', payload: {} }, 'github', 'repo-1');
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).toContain('[WEBHOOK: github/push]');
    expect(prompt).not.toContain('from="github-ch"');
  });

  it('system message is formatted without from=', () => {
    seedDestination('discord-main', 'discord', 'chan-1');
    insertWithRouting('s1', 'system', { action: 'test', status: 'ok', result: null }, 'discord', 'chan-1');
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).toContain('[SYSTEM RESPONSE]');
    expect(prompt).not.toContain('from="discord-main"');
  });
});

describe('mock provider', () => {
  it('should produce init + result events', async () => {
    const provider = new MockProvider({}, (prompt) => `Echo: ${prompt}`);
    const query = provider.query({
      prompt: 'Hello',
      cwd: testCwd,
    });

    const events: ProviderEvent[] = [];
    setTimeout(() => query.end(), 50);

    for await (const event of query.events) {
      events.push(event);
    }

    const typed = events.filter((e) => e.type !== 'activity');
    expect(typed.length).toBeGreaterThanOrEqual(2);
    expect(typed[0].type).toBe('init');
    expect(typed[1].type).toBe('result');
    expect(typed[1]).toMatchObject({ text: 'Echo: Hello' });
  });

  it('should handle push() during active query', async () => {
    const provider = new MockProvider({}, (prompt) => `Re: ${prompt}`);
    const query = provider.query({
      prompt: 'First',
      cwd: testCwd,
    });

    const events: ProviderEvent[] = [];

    setTimeout(() => query.push('Second'), 30);
    setTimeout(() => query.end(), 60);

    for await (const event of query.events) {
      events.push(event);
    }

    const results = events.flatMap((e) => (e.type === 'result' ? [e] : []));
    expect(results).toHaveLength(2);
    expect(results[0].text).toBe('Re: First');
    expect(results[1].text).toBe('Re: Second');
  });
});

function messageRow(id: string, kind: string, content: object, overrides: Partial<MessageInRow> = {}): MessageInRow {
  return {
    id,
    seq: 1,
    kind,
    timestamp: '2026-01-01T00:00:00Z',
    status: 'pending',
    process_after: null,
    recurrence: null,
    series_id: null,
    tries: 0,
    trigger: 1,
    platform_id: kind === 'chat-sdk' ? 'topic-123' : null,
    channel_type: kind === 'chat-sdk' ? 'telegram' : null,
    thread_id: null,
    content: JSON.stringify(content),
    turn_id: null,
    system_prompt_addendum: null,
    ...overrides,
  };
}

const silentTask = (id: string, trigger: 0 | 1 = 1): MessageInRow =>
  messageRow(id, 'task', { prompt: 'compile', suppress_result_text: true }, { trigger, recurrence: '0 */2 * * *' });
const loudTask = (id: string): MessageInRow => messageRow(id, 'task', { prompt: 'compile' });
const chatSdk = (id: string, trigger: 0 | 1 = 1): MessageInRow =>
  messageRow(id, 'chat-sdk', { text: 'hi' }, { trigger });

describe('shouldSuppressResultText over the contributor set', () => {
  it.each([
    ['only silent tasks', [silentTask('t1'), silentTask('t2')], true],
    ['a single silent task', [silentTask('t1')], true],
    ['a chat contributor after the task', [silentTask('t1'), chatSdk('c1')], false],
    ['a chat contributor before the task', [chatSdk('c1'), silentTask('t1')], false],
    ['a non-silent task contributor', [silentTask('t1'), loudTask('t2')], false],
    ['no contributors', [], false],
  ])('%s', (_label, contributors, expected) => {
    expect(_testOnly_shouldSuppressResultText(contributors)).toBe(expected);
  });
});

describe('splitDeferredDedicatedTurn', () => {
  const task = silentTask('t1');
  const task2 = silentTask('t2');
  const chat = chatSdk('c1');
  const context = chatSdk('ctx', 0);
  it.each([
    ['splits a silent task out of a task+chat batch', [task, chat], [chat], [task]],
    ['splits regardless of order', [chat, task], [chat], [task]],
    ['keeps a lone silent task', [task], [task], []],
    ['keeps a silent task whose only companions are trigger=0 context', [task, context], [task, context], []],
    ['leaves a batch without silent tasks alone', [chat], [chat], []],
    ['defers every silent task', [task, chat, task2], [chat], [task, task2]],
  ])('%s', (_label, batch, run, deferred) => {
    expect(_testOnly_splitDeferredDedicatedTurn(batch)).toEqual({ run, deferred });
  });
});

const PIPELINE_KINDS: ReadonlySet<string> = new Set(['pipeline_response']);

describe('shouldDeferFollowUpsForDedicatedTurn', () => {
  const row = (id: string, kind: string) => messageRow(id, kind, { text: 'hi' });
  it.each([
    ['chat during a dedicated turn', true, [row('c1', 'chat-sdk')], true],
    ['a task during a dedicated turn', true, [row('t1', 'task')], true],
    ['chat during an interactive turn', false, [row('c1', 'chat-sdk')], false],
    ['system rows, which feed the active turn', true, [row('s1', 'system')], false],
    ['pipeline_response plumbing', true, [row('q1', 'pipeline_response')], false],
    ['chat mixed with plumbing', true, [row('s1', 'system'), row('c1', 'chat-sdk')], true],
    ['nothing pending', true, [], false],
  ])('%s', (_label, dedicated, pending, expected) => {
    expect(_testOnly_shouldDeferFollowUpsForDedicatedTurn(dedicated, pending, PIPELINE_KINDS)).toBe(expected);
  });
});

describe('shouldDeferFollowUpsToFreshTurn', () => {
  const row = (id: string, kind: string) => messageRow(id, kind, { text: '补充重审证据' });

  it('defers conversational input even when the active turn is ordinary chat', () => {
    expect(_testOnly_shouldDeferFollowUpsToFreshTurn([row('feedback', 'chat-sdk')], PIPELINE_KINDS)).toBe(true);
  });

  it('does not classify Host plumbing as a fresh conversational turn', () => {
    expect(_testOnly_shouldDeferFollowUpsToFreshTurn([row('mcp', 'system')], PIPELINE_KINDS)).toBe(false);
    expect(_testOnly_shouldDeferFollowUpsToFreshTurn([row('query', 'pipeline_response')], PIPELINE_KINDS)).toBe(false);
  });
});

describe('handleIngestFailure', () => {
  let pendingDir: string;

  beforeEach(() => {
    pendingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-ingest-fail-'));
    ensurePendingDir(pendingDir);
    _setRuntimeEventsDirResolverForTests(() => pendingDir);
    initTestRuntimeContext({ agentGroupId: 'chronicle_agent', sessionId: 'sess-x', incarnationId: 'inc-x' });
  });

  afterEach(() => {
    _setRuntimeEventsDirResolverForTests(null);
    clearTestRuntimeContext();
    fs.rmSync(pendingDir, { recursive: true, force: true });
  });

  function structuredSummaries(): string[] {
    return fs
      .readdirSync(pendingDir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => JSON.parse(fs.readFileSync(path.join(pendingDir, name), 'utf8')) as Record<string, unknown>)
      .filter((row) => row.kind === 'agent.chronicle-ingest-failed')
      .map((row) => String(row.summary));
  }

  function structuredDetails(): Array<Record<string, unknown>> {
    return fs
      .readdirSync(pendingDir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => JSON.parse(fs.readFileSync(path.join(pendingDir, name), 'utf8')) as Record<string, unknown>)
      .filter((row) => row.kind === 'agent.chronicle-ingest-failed')
      .map((row) => JSON.parse(String(row.detail_json)) as Record<string, unknown>);
  }

  function ackStatus(id: string): string | undefined {
    const row = getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as
      { status: string } | undefined;
    return row?.status;
  }

  it('pre-LLM-turn variant: emits its summary, marks rows failed, sends archive chat', () => {
    insertMessage('m1', 'chat', { sender: 'A', text: 'one' });
    insertMessage('m2', 'chat', { sender: 'B', text: 'two' });
    const keep = getPendingMessages();
    handleIngestFailure(keep, extractRouting(keep), new Error('disk full'), {
      summary: 'Chronicle ingest failed before LLM turn',
      logPrefix: 'Chronicle auto-ingest failed',
    });

    expect(structuredSummaries()).toEqual(['Chronicle ingest failed before LLM turn']);
    expect(structuredDetails()[0]?.batchSize).toBe(2);
    expect(ackStatus('m1')).toBe('failed');
    expect(ackStatus('m2')).toBe('failed');
    const out = getUndeliveredMessages().map((m) => JSON.parse(m.content).text);
    expect(out).toContain('Chronicle archive failed before LLM processing: disk full');
  });

  it('follow-up variant: emits the follow-up summary (distinct wording)', () => {
    insertMessage('m1', 'chat', { sender: 'A', text: 'one' });
    const keep = getPendingMessages();
    handleIngestFailure(keep, extractRouting(keep), new Error('boom'), {
      summary: 'Chronicle follow-up ingest failed',
      logPrefix: 'Chronicle auto-ingest follow-up failed',
    });

    expect(structuredSummaries()).toEqual(['Chronicle follow-up ingest failed']);
    expect(ackStatus('m1')).toBe('failed');
    const out = getUndeliveredMessages().map((m) => JSON.parse(m.content).text);
    expect(out).toContain('Chronicle archive failed before LLM processing: boom');
  });

  it('forwards in_reply_to from the full RoutingContext into the archive-failed chat', () => {
    insertMessage('m1', 'chat', { sender: 'A', text: 'one' });
    const keep = getPendingMessages();
    handleIngestFailure(keep, extractRouting(keep), new Error('disk full'), {
      summary: 'Chronicle ingest failed before LLM turn',
      logPrefix: 'Chronicle auto-ingest failed',
    });

    const row = getUndeliveredMessages().find(
      (m) => JSON.parse(m.content).text === 'Chronicle archive failed before LLM processing: disk full',
    );
    expect(row?.in_reply_to).toBe('m1');
  });
});

class RecordingProvider implements AgentProvider {
  readonly supportsNativeSlashCommands = false;
  readonly initialPrompts: string[] = [];
  readonly pushedPrompts: string[] = [];
  readonly currentTurns: Array<CurrentTurnState | undefined> = [];
  private queryCount = 0;
  private finishFirst: (() => void) | null = null;

  isSessionInvalid(): boolean {
    return false;
  }

  query(input: QueryInput): AgentQuery {
    this.initialPrompts.push(input.prompt);
    this.currentTurns.push(getCurrentTurn());
    const myIndex = this.queryCount++;
    const pushed = this.pushedPrompts;
    let ended = false;
    let aborted = false;
    let wake: (() => void) | null = null;

    const events: AsyncIterable<ProviderEvent> = {
      async *[Symbol.asyncIterator]() {
        yield { type: 'init', continuation: `rec-session-${myIndex}` };
        yield { type: 'activity' };
        if (myIndex === 0) {
          while (!ended && !aborted) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
            wake = null;
          }
        }
        yield { type: 'result', text: `ran:${input.prompt.slice(0, 40)}` };
      },
    };

    const finish = () => {
      ended = true;
      wake?.();
    };
    if (myIndex === 0) this.finishFirst = finish;

    return {
      push: (message: string) => {
        pushed.push(message);
        wake?.();
      },
      end: finish,
      events,
      abort: () => {
        aborted = true;
        wake?.();
      },
    };
  }

  finishFirstTurn(): void {
    this.finishFirst?.();
  }
}

function ackStatusOf(id: string): string | undefined {
  const row = getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as
    { status: string } | undefined;
  return row?.status;
}

function ackCrashCauseOf(
  id: string,
): { crash_classification: string | null; crash_message: string | null } | undefined {
  return getOutboundDb()
    .prepare('SELECT crash_classification, crash_message FROM processing_ack WHERE message_id = ?')
    .get(id) as { crash_classification: string | null; crash_message: string | null } | undefined;
}

describe('skill manifest continuation rotation', () => {
  it('clears a stale Codex continuation the first time custom skills appear', async () => {
    const oldHome = process.env.HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-loop-codex-home-'));
    const skillDir = path.join(home, '.codex', 'skills', 'ask');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      ['---', 'name: ask', 'description: Guided article discussion', '---', '', '# Ask', ''].join('\n'),
    );

    try {
      process.env.HOME = home;
      setContinuation('codex', 'old-thread-without-skills');
      const stop = new AbortController();
      stop.abort();

      await runPollLoop({ provider: new MockProvider(), providerName: 'codex', cwd: testCwd, stopSignal: stop.signal });

      expect(getContinuation('codex')).toBeUndefined();
      const fingerprint = getSkillManifestFingerprint('codex');
      expect(fingerprint).toBeTruthy();

      setContinuation('codex', 'fresh-thread-with-current-skills');
      await runPollLoop({ provider: new MockProvider(), providerName: 'codex', cwd: testCwd, stopSignal: stop.signal });
      expect(getContinuation('codex')).toBe('fresh-thread-with-current-skills');
      expect(getSkillManifestFingerprint('codex')).toBe(fingerprint);
    } finally {
      if (oldHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = oldHome;
      }
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('refreshes the Codex skill manifest before each turn in a long-lived container', async () => {
    class ContinuationRecordingProvider implements AgentProvider {
      readonly supportsNativeSlashCommands = false;
      readonly continuations: Array<string | undefined> = [];

      isSessionInvalid(): boolean {
        return false;
      }

      query(input: QueryInput): AgentQuery {
        const index = this.continuations.length;
        this.continuations.push(input.continuation);
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: `thread-${index}` };
            yield { type: 'result', text: `turn-${index}` };
          },
        };
        return { push() {}, end() {}, events, abort() {} };
      }
    }

    const oldHome = process.env.HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-loop-codex-hot-home-'));
    const writeSkill = (name: string) => {
      const skillDir = path.join(home, '.codex', 'skills', name);
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        ['---', `name: ${name}`, `description: ${name} skill`, '---', '', `# ${name}`, ''].join('\n'),
      );
    };

    try {
      process.env.HOME = home;
      writeSkill('ask');

      const provider = new ContinuationRecordingProvider();
      const stop = new AbortController();
      const loop = runPollLoop({ provider, providerName: 'codex', cwd: testCwd, stopSignal: stop.signal });

      insertMessage('skill-hot-1', 'chat', { text: 'first turn' });
      await waitFor(() => provider.continuations.length >= 1);
      await waitFor(() => ackStatusOf('skill-hot-1') === 'completed');
      expect(provider.continuations[0]).toBeUndefined();
      expect(getContinuation('codex')).toBe('thread-0');

      writeSkill('word');
      insertMessage('skill-hot-2', 'chat', { text: 'second turn after skill sync' });
      await waitFor(() => provider.continuations.length >= 2);
      await waitFor(() => ackStatusOf('skill-hot-2') === 'completed');
      expect(provider.continuations[1]).toBeUndefined();
      expect(getContinuation('codex')).toBe('thread-1');

      stop.abort();
      await loop;
    } finally {
      if (oldHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = oldHome;
      }
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('a task arriving mid-turn runs as its own query, never pushed', () => {
  it('ends the active turn and runs the digest as a fresh query', async () => {
    const provider = new RecordingProvider();
    const stop = new AbortController();
    const loopPromise = runPollLoop({ provider, providerName: 'rec', cwd: testCwd, stopSignal: stop.signal });

    try {
      insertMessage('chat-1', 'chat', { text: 'hello' });
      await waitFor(() => provider.initialPrompts.length >= 1);

      insertMessage('digest-1', 'task', {
        prompt: 'build digest',
        kind: 'email_digest',
        suppress_result_text: true,
      });

      await waitFor(() => provider.initialPrompts.some((p) => p.includes('build digest')));

      expect(provider.pushedPrompts.join('\n')).not.toContain('build digest');
      expect(provider.initialPrompts.some((p) => p.includes('build digest'))).toBe(true);
    } finally {
      stop.abort();
      await loopPromise;
    }
  });

  it('also gives a non-silent task a fresh turn so attribution cannot inherit the active chat', async () => {
    const provider = new RecordingProvider();
    const stop = new AbortController();
    const loopPromise = runPollLoop({ provider, providerName: 'rec', cwd: testCwd, stopSignal: stop.signal });

    try {
      insertMessage('chat-before-loud-task', 'chat', { text: 'start a long chat turn' });
      await waitFor(() => provider.initialPrompts.length >= 1);

      insertMessage('loud-task-1', 'task', { prompt: 'run visible maintenance' });
      await waitFor(() => provider.initialPrompts.some((prompt) => prompt.includes('run visible maintenance')));

      expect(provider.pushedPrompts.join('\n')).not.toContain('run visible maintenance');
      expect(provider.initialPrompts.some((prompt) => prompt.includes('run visible maintenance'))).toBe(true);
    } finally {
      stop.abort();
      await loopPromise;
    }
  });
});

describe('chat arriving during a silent-task turn runs as its own query', () => {
  it('defers live chat out of a dedicated silent-task turn and replays it as a fresh query', async () => {
    const provider = new RecordingProvider();
    const stop = new AbortController();
    const loopPromise = runPollLoop({ provider, providerName: 'rec', cwd: testCwd, stopSignal: stop.signal });

    try {
      insertMessage('compile-1', 'task', { prompt: 'compile chronicle', suppress_result_text: true });
      await waitFor(() => provider.initialPrompts.length >= 1);

      insertMessage('chat-lateral', 'chat', { text: 'remember xiaoice' });
      await waitFor(() => provider.initialPrompts.some((p) => p.includes('remember xiaoice')));

      expect(provider.pushedPrompts.join('\n')).not.toContain('remember xiaoice');
    } finally {
      stop.abort();
      await loopPromise;
    }
  });
});

describe('a chat follow-up gets a fresh initial batch', () => {
  it('does not acknowledge a re-review reply through best-effort push()', async () => {
    const provider = new RecordingProvider();
    const stop = new AbortController();
    const loopPromise = runPollLoop({ provider, providerName: 'rec', cwd: testCwd, stopSignal: stop.signal });

    try {
      insertMessage('revision-notice', 'chat', { text: '等待用户下一条回复补充具体要求' });
      await waitFor(() => provider.initialPrompts.length >= 1);

      insertMessage('revision-feedback', 'chat-sdk', {
        text: '当前核心是先把单图结构性能拉到至少接近 KHI',
      });

      await waitFor(() => provider.initialPrompts.some((prompt) => prompt.includes('单图结构性能')));
      await waitFor(() => ackStatusOf('revision-feedback') === 'completed');

      expect(provider.pushedPrompts.join('\n')).not.toContain('单图结构性能');
      expect(provider.initialPrompts[0]).toContain('等待用户下一条回复');
      expect(provider.initialPrompts.slice(1).some((prompt) => prompt.includes('单图结构性能'))).toBe(true);
    } finally {
      provider.finishFirstTurn();
      stop.abort();
      await loopPromise;
    }
  });
});

describe('chat arriving during a task turn runs as its own query', () => {
  it('keeps a non-silent task turn exclusive and publishes a fresh chat current_turn', async () => {
    const provider = new RecordingProvider();
    const stop = new AbortController();
    const loopPromise = runPollLoop({ provider, providerName: 'rec', cwd: testCwd, stopSignal: stop.signal });

    try {
      insertMessage('visible-task-1', 'task', { prompt: 'run visible maintenance' });
      await waitFor(() => provider.initialPrompts.length >= 1);
      expect(getCurrentTurn()).toMatchObject({
        classification: 'task',
        taskId: 'visible-task-1',
        contributorIds: ['visible-task-1'],
      });

      insertMessage('chat-during-visible-task', 'chat', { text: 'do not attribute this chat to maintenance' });
      await waitFor(
        () =>
          provider.pushedPrompts.some((prompt) => prompt.includes('do not attribute this chat')) ||
          provider.initialPrompts.some((prompt) => prompt.includes('do not attribute this chat')),
      );

      provider.finishFirstTurn();
      await waitFor(() => ackStatusOf('chat-during-visible-task') === 'completed');

      expect(provider.pushedPrompts.join('\n')).not.toContain('do not attribute this chat');
      expect(provider.initialPrompts.some((prompt) => prompt.includes('do not attribute this chat'))).toBe(true);
      expect(provider.currentTurns[0]).toMatchObject({
        classification: 'task',
        taskId: 'visible-task-1',
        contributorIds: ['visible-task-1'],
      });
      expect(provider.currentTurns[1]).toMatchObject({
        classification: 'chat',
        inReplyTo: 'chat-during-visible-task',
        taskIds: [],
        contributorIds: ['chat-during-visible-task'],
      });
      expect(provider.currentTurns[1]?.taskId).toBeUndefined();
    } finally {
      provider.finishFirstTurn();
      stop.abort();
      await loopPromise;
    }
  });
});

describe('a crashed turn leaves the task retryable', () => {
  it('marks processing_ack crashed when the turn generator throws', async () => {
    const stop = new AbortController();
    const crashingProvider: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(): AgentQuery {
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            try {
              yield { type: 'init', continuation: 'crash-session' };
              throw new Error('SIGKILL: container OOM');
            } finally {
              stop.abort();
            }
          },
        };
        return { push() {}, end() {}, events, abort() {} };
      },
    };

    insertMessage('cron-assemble', 'task', { prompt: 'daily_assemble', suppress_result_text: true });
    const exits: number[] = [];

    try {
      await runPollLoop({
        provider: crashingProvider,
        providerName: 'crash',
        cwd: testCwd,
        stopSignal: stop.signal,
        exitProcess: (code) => exits.push(code),
      });

      expect(ackStatusOf('cron-assemble')).toBe('crashed');
      expect(getCurrentTurn()).toMatchObject({ classification: 'no-turn' });
      expect(exits).toEqual([0]);
    } finally {
      stop.abort();
    }
  });
});

describe('a tool-call guard that cannot start', () => {
  async function runGuardFailure(tries: number) {
    const stop = new AbortController();
    const provider: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => true,
      query(): AgentQuery {
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            try {
              throw new ToolGuardStartupError('codex', ['first reason', 'second reason']);
            } finally {
              stop.abort();
            }
          },
        };
        return { push() {}, end() {}, events, abort() {} };
      },
    };
    insertMessage('guard-chat', 'chat', { text: 'hello' });
    getInboundDb().prepare('UPDATE messages_in SET tries = ? WHERE id = ?').run(tries, 'guard-chat');
    await runPollLoop({
      provider,
      providerName: 'codex',
      cwd: testCwd,
      stopSignal: stop.signal,
      exitProcess: () => {},
    });
    return getUndeliveredMessages()
      .filter((row) => row.kind === 'chat')
      .map((row) => JSON.parse(row.content).text as string);
  }

  it('says a retry is coming on the first failure and leaves the message retryable', async () => {
    const texts = await runGuardFailure(0);
    expect(texts).toEqual(['启动时出了问题，正在自动重试，成功后会回复这条消息。']);
    expect(ackStatusOf('guard-chat')).toBe('crashed');
  });

  it('stays quiet on a retry that fails again', async () => {
    expect(await runGuardFailure(2)).toEqual([]);
    expect(ackStatusOf('guard-chat')).toBe('crashed');
  });

  it('says the message was dropped once the Host has no retries left', async () => {
    expect(await runGuardFailure(TURN_CRASH_MAX_TRIES)).toEqual([
      '重试多次后仍然无法启动，这条消息没有处理，请稍后重新发送。',
    ]);
  });

  it('reports a dropped message even when another row in the batch still has retries', () => {
    const notice = toolGuardStartupNotice([
      { tries: TURN_CRASH_MAX_TRIES, content: '{}' },
      { tries: 1, content: '{}' },
    ]);
    expect(notice).toContain('没有处理');
  });

  it('promises no retry for a row that parks on a crash', () => {
    expect(toolGuardStartupNotice([{ tries: 0, content: JSON.stringify({ replayPolicy: 'park' }) }])).toBeNull();
    expect(
      toolGuardStartupNotice([
        { tries: 0, content: JSON.stringify({ replayPolicy: 'park' }) },
        { tries: 0, content: '{}' },
      ]),
    ).toContain('正在自动重试');
  });

  it('never shows the technical reason in the channel', async () => {
    const texts = await runGuardFailure(0);
    expect(texts.join('')).not.toContain('first reason');
  });
});

describe('terminal upstream task results', () => {
  for (const classification of ['network', 'rate-limit', 'capacity'] as const) {
    it(`retries a failed ${classification} task result through the host`, async () => {
      const stop = new AbortController();
      const message = 'stream disconnected before completion: upstream request failed';
      const provider: AgentProvider = {
        supportsNativeSlashCommands: false,
        isSessionInvalid: () => false,
        query(): AgentQuery {
          const events: AsyncIterable<ProviderEvent> = {
            async *[Symbol.asyncIterator]() {
              try {
                yield { type: 'init', continuation: 'failed-task-session' };
                yield { type: 'error', message: 'Reconnecting... 5/5', classification: 'network', retryInFlight: true };
                yield { type: 'error', message, classification };
                yield { type: 'result', text: message, isError: true };
              } finally {
                stop.abort();
              }
            },
          };
          return { push() {}, end() {}, events, abort() {} };
        },
      };
      insertMessage('terminal-task', 'task', { prompt: 'compile', suppress_result_text: true });
      const exits: number[] = [];
      await runPollLoop({
        provider,
        providerName: 'codex',
        cwd: testCwd,
        stopSignal: stop.signal,
        exitProcess: (code) => exits.push(code),
      });
      expect(ackStatusOf('terminal-task')).toBe('crashed');
      expect(ackCrashCauseOf('terminal-task')).toEqual({
        crash_classification: classification,
        crash_message: message,
      });
      expect(exits).toEqual([0]);
      expect(getUndeliveredMessages().filter((row) => row.kind === 'chat')).toHaveLength(0);
      expect(getCurrentTurn()).toMatchObject({ classification: 'no-turn' });
    });
  }

  for (const scenario of [
    { name: 'retry recovered', classification: 'network', isError: false, retryInFlight: true, kind: 'task' },
    { name: 'only an in-flight retry', classification: 'network', isError: true, retryInFlight: true, kind: 'task' },
    { name: 'quota', classification: 'quota', isError: true, retryInFlight: false, kind: 'task' },
    { name: 'auth', classification: 'auth', isError: true, retryInFlight: false, kind: 'task' },
    { name: 'unknown', classification: 'unknown', isError: true, retryInFlight: false, kind: 'task' },
    { name: 'interactive chat', classification: 'network', isError: true, retryInFlight: false, kind: 'chat' },
  ] as const) {
    it(`keeps the existing completion for ${scenario.name}`, async () => {
      const stop = new AbortController();
      const provider: AgentProvider = {
        supportsNativeSlashCommands: false,
        isSessionInvalid: () => false,
        query(): AgentQuery {
          const events: AsyncIterable<ProviderEvent> = {
            async *[Symbol.asyncIterator]() {
              try {
                yield { type: 'init', continuation: 'guard-session' };
                yield {
                  type: 'error',
                  message: 'provider notice',
                  classification: scenario.classification,
                  retryInFlight: scenario.retryInFlight,
                };
                yield { type: 'result', text: 'provider result', isError: scenario.isError };
              } finally {
                stop.abort();
              }
            },
          };
          return { push() {}, end() {}, events, abort() {} };
        },
      };
      insertMessage('guard-task', scenario.kind, { prompt: 'compile', text: 'probe', suppress_result_text: true });
      const exits: number[] = [];
      await runPollLoop({
        provider,
        providerName: 'codex',
        cwd: testCwd,
        stopSignal: stop.signal,
        exitProcess: (code) => exits.push(code),
      });
      expect(ackStatusOf('guard-task')).toBe('completed');
      expect(exits).toEqual([]);
    });
  }
});

describe('a crashed turn carries the provider cause across to the host', () => {
  it('stamps the upstream classification and wording from the turn that crashed', async () => {
    const stop = new AbortController();
    const capacityProvider: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(): AgentQuery {
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            try {
              yield { type: 'init', continuation: 'capacity-session' };
              yield {
                type: 'error',
                message: 'Selected model is at capacity. Please try a different model.',
                classification: 'capacity',
              };
              throw new Error('turn aborted after provider error');
            } finally {
              stop.abort();
            }
          },
        };
        return { push() {}, end() {}, events, abort() {} };
      },
    };

    insertMessage('cron-capacity', 'task', { prompt: 'scheduled_check', suppress_result_text: true });

    try {
      await runPollLoop({
        provider: capacityProvider,
        providerName: 'codex',
        cwd: testCwd,
        stopSignal: stop.signal,
        exitProcess: () => {},
      });

      expect(ackStatusOf('cron-capacity')).toBe('crashed');
      expect(ackCrashCauseOf('cron-capacity')).toEqual({
        crash_classification: 'capacity',
        crash_message: 'Selected model is at capacity. Please try a different model.',
      });
    } finally {
      stop.abort();
    }
  });

  it('leaves the stamp empty when the provider error is one waiting cannot fix', async () => {
    const stop = new AbortController();
    const authProvider: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(): AgentQuery {
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            try {
              yield { type: 'init', continuation: 'auth-session' };
              yield { type: 'error', message: 'unauthorized: invalid api key', classification: 'auth' };
              throw new Error('turn aborted after provider error');
            } finally {
              stop.abort();
            }
          },
        };
        return { push() {}, end() {}, events, abort() {} };
      },
    };

    insertMessage('cron-auth', 'task', { prompt: 'scheduled_check', suppress_result_text: true });

    try {
      await runPollLoop({
        provider: authProvider,
        providerName: 'codex',
        cwd: testCwd,
        stopSignal: stop.signal,
        exitProcess: () => {},
      });

      expect(ackStatusOf('cron-auth')).toBe('crashed');
      expect(ackCrashCauseOf('cron-auth')).toEqual({ crash_classification: null, crash_message: null });
    } finally {
      stop.abort();
    }
  });
});

describe('turn-failure notice', () => {
  const noticeRows = failureNoticeRows;

  it('surfaces a ⚠️ notice carrying the quota reason on an empty interactive turn', async () => {
    const quotaThenEmpty = scriptedProvider([
      { type: 'init', continuation: 'gemini-402-session' },
      {
        type: 'error',
        message: 'request failed (code 402): quote_exceeded: You have reached your subscription quota limit.',
        classification: 'rate-limit',
      },
      { type: 'result', text: null },
    ]);
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: quotaThenEmpty,
      providerName: 'gemini',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertMessage('chat-402', 'chat', { sender: 'Wen', text: '总结一下这篇文章' });
      await waitFor(() => noticeRows().length >= 1);
      const parsed = JSON.parse(noticeRows()[0].content) as { text: string; agent_error: boolean };
      expect(parsed.text).toContain('本轮未能生成回复');
      expect(parsed.text).toContain('quota');
      expect(parsed.agent_error).toBe(true);
    } finally {
      stop.abort();
      await loopPromise;
    }
  });

  it('carries in_reply_to on the notice, so an inject-test capture grant can still match it', async () => {
    const quotaThenEmpty = scriptedProvider([
      { type: 'init', continuation: 'gemini-402-session-2' },
      { type: 'result', text: null },
    ]);
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: quotaThenEmpty,
      providerName: 'gemini',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertMessage('chat-empty-reply-to', 'chat', { sender: 'Wen', text: 'probe' });
      await waitFor(() => noticeRows().length >= 1);
      const row = getUndeliveredMessages().find((m) => JSON.parse(m.content).text?.includes('本轮未能生成回复'));
      expect(row?.in_reply_to).toBe('chat-empty-reply-to');
    } finally {
      stop.abort();
      await loopPromise;
    }
  });

  it('does NOT surface a notice when the turn returns normal text', async () => {
    let ended = false;
    const normalProvider: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(): AgentQuery {
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: 'ok-session' };
            yield { type: 'result', text: 'normal reply' };
          },
        };
        return {
          push() {},
          end() {
            ended = true;
          },
          events,
          abort() {
            ended = true;
          },
        };
      },
    };
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: normalProvider,
      providerName: 'mock',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertMessage('chat-ok', 'chat', { sender: 'Wen', text: 'hi' });
      await waitFor(() => ended);
      await new Promise((r) => setTimeout(r, 20));
      expect(noticeRows().length).toBe(0);
    } finally {
      stop.abort();
      await loopPromise;
    }
  });

  it('does NOT surface a notice for a silent/suppressed task on an empty result', async () => {
    let ended = false;
    const silentEmpty: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(): AgentQuery {
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: 'silent-session' };
            yield { type: 'result', text: null };
          },
        };
        return {
          push() {},
          end() {
            ended = true;
          },
          events,
          abort() {
            ended = true;
          },
        };
      },
    };
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: silentEmpty,
      providerName: 'gemini',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertMessage('cron-silent', 'task', { prompt: 'hourly_scoring', suppress_result_text: true });
      await waitFor(() => ended);
      await new Promise((r) => setTimeout(r, 20));
      expect(noticeRows().length).toBe(0);
    } finally {
      stop.abort();
      await loopPromise;
    }
  });
});

describe('post-stream failure notice (error event, then the stream closes without a result)', () => {
  const noticeRows = failureNoticeRows;
  const networkErrorNoResult = scriptedProvider([
    { type: 'init', continuation: 'post-loop-session' },
    { type: 'error', message: 'connect ECONNREFUSED 127.0.0.1:443', classification: 'network' },
  ]);

  it('surfaces the failure notice when no result event ever arrives', async () => {
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: networkErrorNoResult,
      providerName: 'codex',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertMessage('chat-post-loop', 'chat', { sender: 'Wen', text: 'ping' });
      await waitFor(() => noticeRows().length >= 1);
      const parsed = JSON.parse(noticeRows()[0].content) as { text: string; agent_error: boolean };
      expect(parsed.text).toContain('本轮未能生成回复');
      expect(parsed.text).toContain('ECONNREFUSED');
      expect(parsed.agent_error).toBe(true);
    } finally {
      stop.abort();
      await loopPromise;
    }
  });

  it('does NOT surface the notice for a suppressed/silent task', async () => {
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: networkErrorNoResult,
      providerName: 'codex',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertMessage('cron-post-loop-silent', 'task', { prompt: 'hourly_scoring', suppress_result_text: true });
      await new Promise((r) => setTimeout(r, 60));
      expect(noticeRows().length).toBe(0);
    } finally {
      stop.abort();
      await loopPromise;
    }
  });
});

describe('budget/billing error result delivery', () => {
  function chatRows(): Array<{ text: string; agent_error?: boolean }> {
    const rows = getOutboundDb().prepare(`SELECT content FROM messages_out WHERE kind='chat'`).all() as Array<{
      content: string;
    }>;
    return rows.map((r) => JSON.parse(r.content) as { text: string; agent_error?: boolean });
  }

  function errorResultProvider(text: string, isError: boolean, onEnd?: () => void): AgentProvider {
    return {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(): AgentQuery {
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: 'billing-session' };
            yield { type: 'result', text, isError };
          },
        };
        return {
          push() {},
          end() {
            onEnd?.();
          },
          events,
          abort() {
            onEnd?.();
          },
        };
      },
    };
  }

  it('delivers a billing_error result verbatim to the channel it arrived on, marked agent_error', async () => {
    const billingText = 'Monthly spending limit of $500 reached. Add your own key at https://example.com/keys';
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: errorResultProvider(billingText, true),
      providerName: 'claude',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertRoutedChat('chat-billing', { sender: 'Wen', text: '继续' });
      await waitFor(() => chatRows().some((r) => r.text === billingText));
      const row = chatRows().find((r) => r.text === billingText)!;
      expect(row.text).toBe(billingText);
      expect(row.agent_error).toBe(true);
    } finally {
      stop.abort();
      await loopPromise;
    }
  });

  it('does NOT deliver an isError result for a suppressed/silent task', async () => {
    const billingText = 'Monthly spending limit of $500 reached.';
    let ended = false;
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: errorResultProvider(billingText, true, () => {
        ended = true;
      }),
      providerName: 'claude',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertMessage('cron-billing-silent', 'task', { prompt: 'hourly_scoring', suppress_result_text: true });
      await waitFor(() => ended);
      await new Promise((r) => setTimeout(r, 30));
      expect(chatRows().some((r) => r.text === billingText)).toBe(false);
    } finally {
      stop.abort();
      await loopPromise;
    }
  });

  it('delivers a non-error unwrapped result through the ordinary path', async () => {
    const reply = 'bare text, no envelope';
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: errorResultProvider(reply, false),
      providerName: 'claude',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertRoutedChat('chat-normal-unwrapped', { sender: 'Wen', text: 'hi' });
      await waitFor(() => chatRows().some((r) => r.text === reply));
      const row = chatRows().find((r) => r.text === reply)!;
      expect(row.text).toBe(reply);
      expect(row.agent_error).toBeUndefined();
    } finally {
      stop.abort();
      await loopPromise;
    }
  });
});

describe('silent (suppress_result_text task, non-empty non-error result text)', () => {
  it('does not dispatch the final text for a silent task even though the result carries real text', async () => {
    let ended = false;
    const chattyButSilent: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(): AgentQuery {
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: 'silent-text-session' };
            yield { type: 'result', text: 'No instructions provided.' };
          },
        };
        return {
          push() {},
          end() {
            ended = true;
          },
          events,
          abort() {
            ended = true;
          },
        };
      },
    };
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: chattyButSilent,
      providerName: 'claude',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertMessage('cron-silent-text', 'task', { prompt: 'hourly_scoring', suppress_result_text: true });
      await waitFor(() => ended);
      await new Promise((r) => setTimeout(r, 30));
      const chatRowCount = (
        getOutboundDb().prepare(`SELECT content FROM messages_out WHERE kind='chat'`).all() as unknown[]
      ).length;
      expect(chatRowCount).toBe(0);
    } finally {
      stop.abort();
      await loopPromise;
    }
  });
});

describe('a learning card owns the visible reply this turn (learning before_result_delivery)', () => {
  function chatRows(): Array<{ text?: string; type?: string }> {
    const rows = getOutboundDb().prepare(`SELECT content FROM messages_out WHERE kind='chat'`).all() as Array<{
      content: string;
    }>;
    return rows.map((r) => JSON.parse(r.content) as { text?: string; type?: string });
  }

  it("suppresses the provider final text when a learning_activity row already carries this turn's reply", async () => {
    const learningThenCommentary: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(): AgentQuery {
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: 'learning-session' };
            writeMessageOut({
              id: 'learning-activity-row',
              in_reply_to: null,
              kind: 'chat',
              platform_id: 'tg-chat',
              channel_type: 'telegram',
              thread_id: 'tg-thread',
              content: JSON.stringify({ type: 'learning_activity', text: '今天的练习：完成第 3 课小测' }),
            });
            yield { type: 'result', text: '模型自己的收尾评论，与练习卡片文字不同' };
          },
        };
        return { push() {}, end() {}, events, abort() {} };
      },
    };
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: learningThenCommentary,
      providerName: 'claude',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertRoutedChat('chat-learning', { sender: 'Wen', text: '请出题' });
      await waitFor(() => chatRows().length >= 1);
      await new Promise((r) => setTimeout(r, 30));
      expect(chatRows().length).toBe(1);
      expect(chatRows().some((r) => r.text === '模型自己的收尾评论，与练习卡片文字不同')).toBe(false);
    } finally {
      stop.abort();
      await loopPromise;
    }
  });
});

describe('dispatchResultText reply-to-source normalization for unregistered origins', () => {
  function outRows(): Array<{
    channel_type: string | null;
    platform_id: string | null;
    in_reply_to: string | null;
    text: string;
  }> {
    const rows = getOutboundDb()
      .prepare(`SELECT channel_type, platform_id, in_reply_to, content FROM messages_out WHERE kind='chat'`)
      .all() as Array<{
      channel_type: string | null;
      platform_id: string | null;
      in_reply_to: string | null;
      content: string;
    }>;
    return rows.map((r) => ({ ...r, text: (JSON.parse(r.content) as { text?: string }).text ?? '' }));
  }

  it('delivers a block addressed to the current batch source placeholder via routing, with in_reply_to', async () => {
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: resultProvider(`<message to="unknown:nanoclaw-test-capture:${CAPTURE_PLATFORM_ID}">ok</message>`),
      providerName: 'claude',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertCaptureChat('capture-probe-1', 'probe');
      await waitFor(() => outRows().some((r) => r.text === 'ok'));
      const row = outRows().find((r) => r.text === 'ok')!;
      expect(row.channel_type).toBe('nanoclaw-test-capture');
      expect(row.platform_id).toBe(CAPTURE_PLATFORM_ID);
      expect(row.in_reply_to).toBe('capture-probe-1');
    } finally {
      stop.abort();
      await loopPromise;
    }
  });

  it('still drops a block addressed to an unknown name that is NOT this batch source', async () => {
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: resultProvider('<message to="unknown:telegram:someone-else">leak?</message>'),
      providerName: 'claude',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertCaptureChat('capture-probe-2', 'probe');
      await waitFor(() => outRows().some((r) => r.text.includes('[dropped: unknown destination')));
      expect(outRows().some((r) => r.text.includes('leak?'))).toBe(false);
    } finally {
      stop.abort();
      await loopPromise;
    }
  });
});

describe('dispatchResultText structured-error kinds', () => {
  let pendingDir: string;

  beforeEach(() => {
    pendingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-dispatch-structured-'));
    ensurePendingDir(pendingDir);
    _setRuntimeEventsDirResolverForTests(() => pendingDir);
    initTestRuntimeContext({ agentGroupId: 'g1', sessionId: 'sess-dispatch', incarnationId: 'inc-dispatch' });
  });

  afterEach(() => {
    _setRuntimeEventsDirResolverForTests(null);
    clearTestRuntimeContext();
    fs.rmSync(pendingDir, { recursive: true, force: true });
  });

  const structuredEvents = () => readStructuredEvents(pendingDir);

  it('emits agent.unknown-destination with the destination name, a body preview, and routing', async () => {
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: resultProvider('<message to="unknown:telegram:someone-else">leak?</message>'),
      providerName: 'claude',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertCaptureChat('capture-probe-unknown-dest', 'probe');
      await waitFor(() => structuredEvents().some((e) => e.kind === 'agent.unknown-destination'));
      const evt = structuredEvents().find((e) => e.kind === 'agent.unknown-destination')!;
      expect(evt.severity).toBe('warn');
      expect(evt.detail.toName).toBe('unknown:telegram:someone-else');
      expect(evt.detail.droppedBodyPreview).toBe('leak?');
      expect(evt.detail.channelType).toBe('nanoclaw-test-capture');
      expect(structuredEvents().some((e) => e.kind === 'observability.event-write-failed')).toBe(false);
    } finally {
      stop.abort();
      await loopPromise;
    }
  });

  it('emits agent.no-message-blocks at info when the group has no configured destinations (nowhere to route by design)', async () => {
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: resultProvider('<internal>thinking only, no deliverable message</internal>'),
      providerName: 'claude',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertCaptureChat('capture-probe-no-blocks', 'probe');
      await waitFor(() => structuredEvents().some((e) => e.kind === 'agent.no-message-blocks'));
      const evt = structuredEvents().find((e) => e.kind === 'agent.no-message-blocks')!;
      expect(evt.severity).toBe('info');
      expect(evt.detail.droppedTextLength).toBeGreaterThan(0);
      expect(String(evt.detail.droppedTextPreview)).toContain('thinking only');
      expect(structuredEvents().some((e) => e.kind === 'observability.event-write-failed')).toBe(false);
    } finally {
      stop.abort();
      await loopPromise;
    }
  });

  it('emits agent.no-message-blocks at info when the group HAS destinations but the output was entirely <internal> (nothing substantive was dropped)', async () => {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('primary', 'Primary', 'channel', 'nanoclaw-test-capture', ?, NULL)`,
      )
      .run(CAPTURE_PLATFORM_ID);
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: resultProvider('<internal>thinking only, no deliverable message</internal>'),
      providerName: 'claude',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertCaptureChat('capture-probe-no-blocks-with-dest', 'probe');
      await waitFor(() => structuredEvents().some((e) => e.kind === 'agent.no-message-blocks'));
      const evt = structuredEvents().find((e) => e.kind === 'agent.no-message-blocks')!;
      expect(evt.severity).toBe('info');
    } finally {
      stop.abort();
      await loopPromise;
    }
  });

  it('keeps agent.no-message-blocks at warn when the group HAS destinations and the dropped text was substantive (real prompt/format bug)', async () => {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('primary', 'Primary', 'channel', 'nanoclaw-test-capture', ?, NULL)`,
      )
      .run(CAPTURE_PLATFORM_ID);
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('secondary', 'Secondary', 'channel', 'nanoclaw-test-capture', 'inject-test:99999999-2222-4333-8444-555555555555', NULL)`,
      )
      .run();
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: resultProvider('The answer is 42, forgot to wrap this in a message tag.'),
      providerName: 'claude',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      getInboundDb()
        .prepare(
          `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, content)
           VALUES ('capture-probe-no-blocks-substantive', 'task', datetime('now'), 'pending', NULL, 'widget', NULL, ?)`,
        )
        .run(JSON.stringify({ sender: 'Wen', text: 'probe' }));
      await waitFor(() => structuredEvents().some((e) => e.kind === 'agent.no-message-blocks'));
      const evt = structuredEvents().find((e) => e.kind === 'agent.no-message-blocks')!;
      expect(evt.severity).toBe('warn');
    } finally {
      stop.abort();
      await loopPromise;
    }
  });
});

describe('agent.sdk-error evidence fields (provider / retryStreak)', () => {
  let pendingDir: string;

  beforeEach(() => {
    pendingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-sdk-error-structured-'));
    ensurePendingDir(pendingDir);
    _setRuntimeEventsDirResolverForTests(() => pendingDir);
    initTestRuntimeContext({ agentGroupId: 'g1', sessionId: 'sess-sdk-error', incarnationId: 'inc-sdk-error' });
  });

  afterEach(() => {
    _setRuntimeEventsDirResolverForTests(null);
    clearTestRuntimeContext();
    fs.rmSync(pendingDir, { recursive: true, force: true });
  });

  const twiceErroringProvider = () =>
    scriptedProvider([
      { type: 'init', continuation: 'sdk-error-session' },
      { type: 'error', message: 'first blip', classification: 'network' },
      { type: 'error', message: 'second blip', classification: 'network' },
      { type: 'result', text: 'recovered' },
    ]);

  const structuredEvents = () => readStructuredEvents(pendingDir);

  it('carries provider and a per-turn retryStreak that counts consecutive error events', async () => {
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: twiceErroringProvider(),
      providerName: 'claude',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertCaptureChat('capture-probe-sdk-error', 'probe');
      await waitFor(() => structuredEvents().filter((e) => e.kind === 'agent.sdk-error').length >= 2);
      const sdkErrors = structuredEvents()
        .filter((e) => e.kind === 'agent.sdk-error')
        .sort((a, b) => Number(a.detail.retryStreak) - Number(b.detail.retryStreak));
      expect(sdkErrors).toHaveLength(2);
      expect(sdkErrors[0]!.detail.provider).toBe('claude');
      expect(sdkErrors[0]!.detail.retryStreak).toBe(1);
      expect(sdkErrors[0]!.detail.rawMessage).toBe('first blip');
      expect(sdkErrors[1]!.detail.provider).toBe('claude');
      expect(sdkErrors[1]!.detail.retryStreak).toBe(2);
      expect(sdkErrors[1]!.detail.rawMessage).toBe('second blip');
    } finally {
      stop.abort();
      await loopPromise;
    }
  });
});

describe('double-send guard: final-result restatement of a send_message push', () => {
  const insertChat = (id: string, text: string) => insertRoutedChat(id, { sender: 'Wen', text });

  function chatRowsWithText(text: string): number {
    const rows = getOutboundDb().prepare(`SELECT content FROM messages_out WHERE kind='chat'`).all() as Array<{
      content: string;
    }>;
    return rows.filter((r) => {
      try {
        return (JSON.parse(r.content) as { text?: unknown }).text === text;
      } catch {
        return false;
      }
    }).length;
  }

  function doubleEmitProvider(pushText: string, finalText: string): AgentProvider {
    let pushed = false;
    return {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(): AgentQuery {
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: 'dbl-session' };
            if (!pushed) {
              pushed = true;
              writeMessageOut({
                id: 'send-msg-row',
                in_reply_to: null,
                kind: 'chat',
                platform_id: 'tg-chat',
                channel_type: 'telegram',
                thread_id: 'tg-thread',
                content: JSON.stringify({ text: pushText }),
              });
            }
            yield { type: 'result', text: finalText };
          },
        };
        return { push() {}, end() {}, events, abort() {} };
      },
    };
  }

  it('delivers the reply exactly once when the final text duplicates the send_message text', async () => {
    const reply = '这看起来像甲老师一早占位，等他说清楚再判断。';
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: doubleEmitProvider(reply, reply),
      providerName: 'codex',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertChat('chat-dbl', reply);
      await waitFor(() => chatRowsWithText(reply) >= 1);
      await new Promise((r) => setTimeout(r, 40));
      expect(chatRowsWithText(reply)).toBe(1);
    } finally {
      stop.abort();
      await loopPromise;
    }
  });

  it('still delivers a distinct final reply (no false suppression of a real second message)', async () => {
    const ack = '在看';
    const answer = '完整判断：先确认是不是只是去听一下。';
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: doubleEmitProvider(ack, answer),
      providerName: 'codex',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertChat('chat-distinct', answer);
      await waitFor(() => chatRowsWithText(ack) >= 1);
      await new Promise((r) => setTimeout(r, 40));
      expect(chatRowsWithText(ack)).toBe(1);
      expect(chatRowsWithText(answer)).toBe(1);
    } finally {
      stop.abort();
      await loopPromise;
    }
  });

  function automaticReplyProvider(event: Extract<ProviderEvent, { type: 'result' }>): {
    provider: AgentProvider;
    queryCount: () => number;
  } {
    let queries = 0;
    return {
      queryCount: () => queries,
      provider: {
        supportsNativeSlashCommands: false,
        isSessionInvalid: () => false,
        query(): AgentQuery {
          queries++;
          const events: AsyncIterable<ProviderEvent> = {
            async *[Symbol.asyncIterator]() {
              yield { type: 'init', continuation: `replay-session-${queries}` };
              yield event;
            },
          };
          return { push() {}, end() {}, events, abort() {} };
        },
      },
    };
  }

  function makeReplayable(id: string): void {
    getInboundDb().prepare("UPDATE messages_in SET status = 'pending', process_after = NULL WHERE id = ?").run(id);
    getOutboundDb().prepare('DELETE FROM processing_ack WHERE message_id = ?').run(id);
  }

  async function runAutomaticReply(provider: AgentProvider, messageId: string): Promise<void> {
    const stop = new AbortController();
    const loopPromise = runPollLoop({ provider, providerName: 'claude', cwd: testCwd, stopSignal: stop.signal });
    try {
      await waitFor(() => {
        const row = getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(messageId) as
          { status: string } | undefined;
        return row?.status === 'completed';
      });
    } finally {
      stop.abort();
      await loopPromise;
    }
  }

  it('keeps one automatic result row when a replay produces the same text', async () => {
    const messageId = 'chat-replayed-result';
    const text = 'same durable automatic result';
    insertChat(messageId, 'trigger');
    const first = automaticReplyProvider({ type: 'result', text });
    await runAutomaticReply(first.provider, messageId);

    makeReplayable(messageId);
    const replay = automaticReplyProvider({ type: 'result', text });
    await runAutomaticReply(replay.provider, messageId);

    expect(first.queryCount()).toBe(1);
    expect(replay.queryCount()).toBe(1);
    expect(chatRowsWithText(text)).toBe(1);
  });

  it('keeps one named-destination result row when a replay produces the same text', async () => {
    const messageId = 'chat-replayed-destination';
    const text = 'same named destination result';
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('reviewer', 'Reviewer', 'channel', 'telegram', 'tg-reviewer', NULL)`,
      )
      .run();
    insertChat(messageId, 'trigger');
    const event = { type: 'result' as const, text: '<message to="reviewer">same named destination result</message>' };
    await runAutomaticReply(automaticReplyProvider(event).provider, messageId);

    makeReplayable(messageId);
    await runAutomaticReply(automaticReplyProvider(event).provider, messageId);

    expect(chatRowsWithText(text)).toBe(1);
    const row = getOutboundDb()
      .prepare(`SELECT platform_id FROM messages_out WHERE content = ?`)
      .get(JSON.stringify({ text })) as { platform_id: string } | undefined;
    expect(row?.platform_id).toBe('tg-reviewer');
  });

  it('keeps a distinct automatic result from a replay as a separate row', async () => {
    const messageId = 'chat-replayed-distinct';
    insertChat(messageId, 'trigger');
    await runAutomaticReply(automaticReplyProvider({ type: 'result', text: 'first result' }).provider, messageId);

    makeReplayable(messageId);
    await runAutomaticReply(automaticReplyProvider({ type: 'result', text: 'revised result' }).provider, messageId);

    expect(chatRowsWithText('first result')).toBe(1);
    expect(chatRowsWithText('revised result')).toBe(1);
  });
});

describe('dispatchResultText session_routing fallback (widget send-prompt reply path)', () => {
  function insertWidgetPrompt(id: string, text: string): void {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, content)
         VALUES (?, 'chat', datetime('now'), 'pending', NULL, 'widget', NULL, ?)`,
      )
      .run(id, JSON.stringify({ userId: 'telegram:1', text, sourceKind: 'widget_prompt', widgetId: 'widget_x' }));
  }

  function seedSessionRouting(channelType: string, platformId: string, threadId: string | null): void {
    getInboundDb()
      .prepare(
        `INSERT INTO session_routing (id, channel_type, platform_id, thread_id) VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET channel_type=excluded.channel_type,
           platform_id=excluded.platform_id, thread_id=excluded.thread_id`,
      )
      .run(channelType, platformId, threadId);
  }

  function outboundChatRows(): Array<{
    platform_id: string | null;
    channel_type: string | null;
    thread_id: string | null;
    text: string;
  }> {
    const rows = getOutboundDb()
      .prepare(`SELECT platform_id, channel_type, thread_id, content FROM messages_out WHERE kind='chat'`)
      .all() as Array<{
      platform_id: string | null;
      channel_type: string | null;
      thread_id: string | null;
      content: string;
    }>;
    return rows.map((r) => ({ ...r, text: (JSON.parse(r.content) as { text: string }).text }));
  }

  it('routes a bare-text reply to session_routing when the batch has no platform routing', async () => {
    const reply = '主动注意由目标带动；被动捕获由显著线索带动。';
    seedSessionRouting('telegram', 'telegram:-100394', 'telegram:-100394:5029');
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: resultProvider(reply),
      providerName: 'claude',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertWidgetPrompt('widget-click-1', '继续讲注意');
      await waitFor(() => outboundChatRows().some((r) => r.text === reply));
      const row = outboundChatRows().find((r) => r.text === reply)!;
      expect(row.channel_type).toBe('telegram');
      expect(row.platform_id).toBe('telegram:-100394');
      expect(row.thread_id).toBe('telegram:-100394:5029');
    } finally {
      stop.abort();
      await loopPromise;
    }
  });

  it('still drops the reply when session_routing is empty and no single destination exists', async () => {
    const reply = 'this reply has nowhere to go';
    const stop = new AbortController();
    const loopPromise = runPollLoop({
      provider: resultProvider(reply),
      providerName: 'claude',
      cwd: testCwd,
      stopSignal: stop.signal,
    });
    try {
      insertWidgetPrompt('widget-click-2', '继续');
      await waitFor(() => {
        const row = getOutboundDb()
          .prepare(`SELECT status FROM processing_ack WHERE message_id='widget-click-2'`)
          .get() as { status: string } | undefined;
        return row?.status === 'completed';
      });
      expect(outboundChatRows().some((r) => r.text === reply)).toBe(false);
    } finally {
      stop.abort();
      await loopPromise;
    }
  });
});

describe('task outcome tracking walks the agent workspace', () => {
  let pendingDir: string;
  let cwd: string;

  beforeEach(() => {
    pendingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-task-outcome-'));
    ensurePendingDir(pendingDir);
    _setRuntimeEventsDirResolverForTests(() => pendingDir);
    initTestRuntimeContext({ agentGroupId: 'g1', sessionId: 'sess-outcome', incarnationId: 'inc-outcome' });
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-agent-cwd-'));
  });

  afterEach(() => {
    _setRuntimeEventsDirResolverForTests(null);
    clearTestRuntimeContext();
    fs.rmSync(pendingDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  function taskOutcomeEvents(): Array<{
    summary: string;
    detail: { artifacts: Array<{ type: string; target: string; detail?: string }>; empty: boolean };
  }> {
    return fs
      .readdirSync(pendingDir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => JSON.parse(fs.readFileSync(path.join(pendingDir, name), 'utf8')) as Record<string, unknown>)
      .filter((row) => String(row.kind) === 'task.outcome')
      .map((row) => ({
        summary: String(row.summary),
        detail: JSON.parse(String(row.detail_json)) as {
          artifacts: Array<{ type: string; target: string; detail?: string }>;
          empty: boolean;
        },
      }));
  }

  it.each(['failed-result', 'thrown', 'unknown-stream'])(
    'records a conservative terminal status for %s even with a tool artifact',
    async (scenario) => {
      const provider: AgentProvider = {
        supportsNativeSlashCommands: false,
        isSessionInvalid: () => false,
        query(input: QueryInput): AgentQuery {
          const events: AsyncIterable<ProviderEvent> = {
            async *[Symbol.asyncIterator]() {
              yield { type: 'init', continuation: 'test-outcome-status' };
              await reportToolCall(input, 'mcp__test__read_item', { id: 'test-item' });
              if (scenario === 'thrown') throw new Error('synthetic provider failure');
              if (scenario === 'failed-result') yield { type: 'result', text: 'synthetic failure', isError: true };
            },
          };
          return { push() {}, end() {}, events, abort() {} };
        },
      };
      insertMessage(`test-status-${scenario}`, 'task', { prompt: 'test status', suppress_result_text: true });
      const stop = new AbortController();
      const loop = runPollLoop({ provider, providerName: 'test', cwd, stopSignal: stop.signal, exitProcess: () => {} });
      await waitFor(() => taskOutcomeEvents().length > 0);
      stop.abort();
      await loop;
      expect(taskOutcomeEvents()[0].detail).toMatchObject({
        empty: false,
        outcomeStatus: scenario === 'unknown-stream' ? 'unknown' : 'failed',
      });
    },
  );

  it('counts a file the agent wrote, not the runtime sidecars around it', async () => {
    const provider: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(): AgentQuery {
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: 'outcome-turn' };
            fs.writeFileSync(path.join(cwd, 'briefing-2026-07-26.md'), 'the briefing\n');
            yield { type: 'result', text: 'done' };
          },
        };
        return { push() {}, end() {}, events, abort() {} };
      },
    };

    insertMessage('task-outcome-1', 'task', { prompt: 'assemble the briefing', suppress_result_text: true });

    const stop = new AbortController();
    const loop = runPollLoop({ provider, providerName: 'outcome-test', cwd, stopSignal: stop.signal });
    await waitFor(() => taskOutcomeEvents().length > 0);
    stop.abort();
    await loop;

    const [event] = taskOutcomeEvents();
    expect(event.detail.empty).toBe(false);
    expect(event.detail).toMatchObject({ outcomeStatus: 'completed' });
    const targets = event.detail.artifacts.map((a) => a.target);
    expect(targets).toContain('briefing-2026-07-26.md');
    expect(targets.some((t) => t.includes('.heartbeat') || t.includes('outbound.db'))).toBe(false);
  });

  it('counts MCP tool calls with no file diff, not just workspace writes', async () => {
    const provider: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(input: QueryInput): AgentQuery {
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: 'outcome-turn-mcp' };
            await reportToolCall(input, 'mcp__feed__write_feed_score', { itemId: 1, score: 0.8 });
            await reportToolCall(input, 'mcp__feed__write_feed_score', { itemId: 2, score: 0.3 });
            yield { type: 'result', text: 'done' };
          },
        };
        return { push() {}, end() {}, events, abort() {} };
      },
    };

    insertMessage('task-outcome-2', 'task', { prompt: 'score pending items', suppress_result_text: true });

    const stop = new AbortController();
    const loop = runPollLoop({ provider, providerName: 'outcome-test', cwd, stopSignal: stop.signal });
    await waitFor(() => taskOutcomeEvents().length > 0);
    stop.abort();
    await loop;

    const [event] = taskOutcomeEvents();
    expect(event.detail.empty).toBe(false);
    expect(event.detail.artifacts).toEqual([
      { type: 'mcp_tool_call', target: 'mcp__feed__write_feed_score', detail: '2 calls' },
    ]);
  });
});

describe('container commands are matched before input and run when the batch is claimed', () => {
  function replies(): string[] {
    return (
      getOutboundDb().prepare(`SELECT content FROM messages_out WHERE kind = 'chat' ORDER BY seq`).all() as Array<{
        content: string;
      }>
    ).map((row) => (JSON.parse(row.content) as { text: string }).text);
  }

  it('answers /resume without a provider turn and still runs the rest of the batch', async () => {
    const provider = new RecordingProvider();
    const stop = new AbortController();
    insertMessage('resume-list', 'chat', { text: '/resume' });
    insertMessage('after-resume', 'chat', { text: 'hello after the command' });
    insertMessage('retired-trigger', 'review-verification-trigger', { reviewId: 'r' });
    const loopPromise = runPollLoop({ provider, providerName: 'rec', cwd: testCwd, stopSignal: stop.signal });
    try {
      await waitFor(() => provider.initialPrompts.length >= 1);
      provider.finishFirstTurn();
      await waitFor(() => ackStatusOf('after-resume') === 'completed');
      expect(ackStatusOf('resume-list')).toBe('completed');
      expect(ackStatusOf('retired-trigger')).toBe('completed');
      expect(replies()[0]).toContain('Saved contexts for rec');
      expect(provider.initialPrompts[0]).toContain('hello after the command');
      expect(provider.initialPrompts[0]).not.toContain('/resume');
      expect(provider.initialPrompts[0]).not.toContain('reviewId');
    } finally {
      provider.finishFirstTurn();
      stop.abort();
      await loopPromise;
    }
  });

  it('switches the continuation before the same batch’s turn starts', async () => {
    const continuations: Array<string | undefined> = [];
    const provider: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(input: QueryInput): AgentQuery {
        continuations.push(input.continuation);
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'result', text: 'done' };
          },
        };
        return { push() {}, end() {}, abort() {}, events };
      },
    };
    rememberContinuationForResume('switch-test', 'saved-context-1');
    insertMessage('resume-switch', 'chat', { text: '/resume saved-context-1' });
    insertMessage('after-switch', 'chat', { text: 'continue there' });
    const stop = new AbortController();
    const loopPromise = runPollLoop({ provider, providerName: 'switch-test', cwd: testCwd, stopSignal: stop.signal });
    try {
      await waitFor(() => continuations.length >= 1);
      expect(continuations[0]).toBe('saved-context-1');
      expect(getContinuation('switch-test')).toBe('saved-context-1');
    } finally {
      stop.abort();
      await loopPromise;
    }
  });

  it('holds a /resume row that woke nothing until a waking row arrives, as before', async () => {
    const provider = new RecordingProvider();
    const stop = new AbortController();
    insertMessage('resume-context', 'chat', { text: '/resume' }, { trigger: 0 });
    const loopPromise = runPollLoop({ provider, providerName: 'rec', cwd: testCwd, stopSignal: stop.signal });
    try {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(ackStatusOf('resume-context')).toBeUndefined();
      insertMessage('owner', 'chat', { text: 'now a real message' });
      await waitFor(() => provider.initialPrompts.length >= 1);
      expect(ackStatusOf('resume-context')).toBe('completed');
      expect(provider.initialPrompts[0]).not.toContain('/resume');
    } finally {
      provider.finishFirstTurn();
      stop.abort();
      await loopPromise;
    }
  });
});

describe('the follow-up poll never pushes a row into the active turn', () => {
  it('takes rows an input handler consumes without pushing them and leaves MCP system rows for the tools', async () => {
    const provider = new RecordingProvider();
    const stop = new AbortController();
    const loopPromise = runPollLoop({ provider, providerName: 'rec', cwd: testCwd, stopSignal: stop.signal });
    try {
      insertMessage('long-turn', 'chat', { text: 'start a long turn' });
      await waitFor(() => provider.initialPrompts.length >= 1);

      insertMessage('mcp-response', 'system', { requestId: 'r1', response: 'ok' });
      insertMessage('stale-trigger', 'review-verification-trigger', { reviewRunId: 'r1' });
      await waitFor(() => ackStatusOf('stale-trigger') === 'completed');
      await new Promise((resolve) => setTimeout(resolve, 1200));

      expect(provider.pushedPrompts).toEqual([]);
      expect(provider.initialPrompts).toHaveLength(1);
      expect(ackStatusOf('mcp-response')).toBeUndefined();
    } finally {
      provider.finishFirstTurn();
      stop.abort();
      await loopPromise;
    }
  });
});

describe('before_agent_start runs before the provider and can narrow the batch', () => {
  it('drops a task whose pre-task script does not wake the agent and runs the rest', async () => {
    const provider = new RecordingProvider();
    const stop = new AbortController();
    insertMessage('gated-task', 'task', { prompt: 'gated work', script: 'echo \'{"wakeAgent":false}\'' });
    insertMessage('woken-task', 'task', {
      prompt: 'woken work',
      script: 'echo \'{"wakeAgent":true,"data":{"found":3}}\'',
    });
    const loopPromise = runPollLoop({ provider, providerName: 'rec', cwd: testCwd, stopSignal: stop.signal });
    try {
      await waitFor(() => provider.initialPrompts.length >= 1, 8000);
      provider.finishFirstTurn();
      await waitFor(() => ackStatusOf('woken-task') === 'completed', 8000);
      expect(ackStatusOf('gated-task')).toBe('completed');
      expect(provider.initialPrompts[0]).toContain('woken work');
      expect(provider.initialPrompts[0]).toContain('found');
      expect(provider.initialPrompts[0]).not.toContain('gated work');
    } finally {
      provider.finishFirstTurn();
      stop.abort();
      await loopPromise;
    }
  });

  it('skips the provider when every task in the batch was gated by its script', async () => {
    const provider = new RecordingProvider();
    const stop = new AbortController();
    insertMessage('only-gated', 'task', { prompt: 'never runs', script: 'echo \'{"wakeAgent":false}\'' });
    const loopPromise = runPollLoop({ provider, providerName: 'rec', cwd: testCwd, stopSignal: stop.signal });
    try {
      await waitFor(() => ackStatusOf('only-gated') === 'completed', 8000);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(provider.initialPrompts).toEqual([]);
    } finally {
      stop.abort();
      await loopPromise;
    }
  });
});

describe('a before_agent_start step that acks its rows failed', () => {
  it('exits the container after a Chronicle archive failure so the Host counts the attempt', async () => {
    const provider = new RecordingProvider();
    const exits: number[] = [];
    const stop = new AbortController();
    getOutboundDb().exec(
      `CREATE TRIGGER fail_chronicle_archive BEFORE INSERT ON messages_out
         WHEN NEW.kind = 'chronicle_command' BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
    );
    insertMessage('archive-row', 'chat', { sender: 'A', text: 'remember this' });
    const watchdog = setTimeout(() => stop.abort(), 5000);
    try {
      await runPollLoop({
        provider,
        providerName: 'rec',
        cwd: testCwd,
        agentGroupId: 'chronicle_agent',
        stopSignal: stop.signal,
        exitProcess: (code) => exits.push(code),
      });
    } finally {
      clearTimeout(watchdog);
      getOutboundDb().exec('DROP TRIGGER fail_chronicle_archive');
    }

    expect(stop.signal.aborted).toBe(false);
    expect(exits).toEqual([0]);
    expect(ackStatusOf('archive-row')).toBe('failed');
    expect(provider.initialPrompts).toEqual([]);
    const notices = getUndeliveredMessages().filter((m) =>
      String(JSON.parse(m.content).text ?? '').startsWith('Chronicle archive failed'),
    );
    expect(notices).toHaveLength(1);
  });
});

describe('acknowledgement waits for the turn to consume its rows', () => {
  it('leaves a row that arrived mid-turn unacknowledged when the turn crashes, so a fresh container gets both again', async () => {
    const exits: number[] = [];
    const gate: { crash?: () => void } = {};
    let started = false;
    const provider: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(): AgentQuery {
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: 'crash-mid-turn' };
            started = true;
            await new Promise<void>((resolve) => {
              gate.crash = resolve;
            });
            throw new Error('provider process killed mid-turn');
          },
        };
        return { push() {}, end() {}, events, abort() {} };
      },
    };
    insertMessage('batch-row', 'chat', { text: 'first message' });
    const loopPromise = runPollLoop({
      provider,
      providerName: 'crash-test',
      cwd: testCwd,
      exitProcess: (code) => exits.push(code),
    });
    await waitFor(() => started);
    insertMessage('late-row', 'chat', { text: 'arrived while the turn ran' });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(ackStatusOf('late-row')).toBeUndefined();
    gate.crash?.();
    await loopPromise;

    expect(ackStatusOf('batch-row')).toBe('crashed');
    expect(ackStatusOf('late-row')).toBeUndefined();
    expect(exits).toHaveLength(1);

    clearStaleProcessingAcks();
    expect(getPendingMessages(true).map((m) => m.id)).toEqual(['batch-row', 'late-row']);
  });

  it('keeps the batch claimed, not completed, until the reply row is written', async () => {
    const stop = new AbortController();
    let ackWhenStreamClosed: string | undefined;
    let replyRowsWhenStreamClosed = -1;
    const provider: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(): AgentQuery {
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            try {
              yield { type: 'init', continuation: 'ack-after-reply' };
              yield { type: 'result', text: 'the reply' };
            } finally {
              ackWhenStreamClosed = ackStatusOf('reply-row');
              replyRowsWhenStreamClosed = getUndeliveredMessages().length;
              stop.abort();
            }
          },
        };
        return { push() {}, end() {}, events, abort() {} };
      },
    };
    insertRoutedChat('reply-row', { text: 'hello' });
    await runPollLoop({ provider, providerName: 'ack-order', cwd: testCwd, stopSignal: stop.signal });

    expect(replyRowsWhenStreamClosed).toBe(1);
    expect(ackWhenStreamClosed).toBe('processing');
    expect(ackStatusOf('reply-row')).toBe('completed');
  });
});

describe('tool side-effect ledger', () => {
  let pendingDir = '';

  beforeEach(() => {
    pendingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-effects-'));
    ensurePendingDir(pendingDir);
    _setRuntimeEventsDirResolverForTests(() => pendingDir);
    initTestRuntimeContext({ agentGroupId: 'g-effects', sessionId: 's-effects', incarnationId: 'inc-1' });
  });

  afterEach(() => {
    _setRuntimeEventsDirResolverForTests(null);
    clearTestRuntimeContext();
    fs.rmSync(pendingDir, { recursive: true, force: true });
  });

  function effects(): Array<{ name: string; status: string; message_id: string | null }> {
    return getOutboundDb()
      .prepare('SELECT name, status, message_id FROM effects ORDER BY started_at, name')
      .all() as Array<{
      name: string;
      status: string;
      message_id: string | null;
    }>;
  }

  function emitTool(input: QueryInput, phase: 'start' | 'end', toolCallId: string, toolName: string): Promise<void> {
    const at = new Date().toISOString();
    const base = { turnId: input.turnId ?? null, provider: 'test', at, toolCallId, toolName, input: { cmd: 'x' } };
    return (
      input.neutralEvents?.emit(
        phase === 'start'
          ? { type: 'tool_execution_start', ...base }
          : { type: 'tool_execution_end', ...base, output: null, status: 'success', startedAt: at },
      ) ?? Promise.resolve()
    );
  }

  it('records an intent for a side-effecting tool, closes it at the end, and skips read-only tools', async () => {
    const stop = new AbortController();
    const provider: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(input): AgentQuery {
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            try {
              yield { type: 'init', continuation: 'ledger' };
              await emitTool(input, 'start', 'call-1', 'mcp__nanoclaw__send_message');
              await emitTool(input, 'end', 'call-1', 'mcp__nanoclaw__send_message');
              await emitTool(input, 'start', 'call-2', 'Read');
              await emitTool(input, 'end', 'call-2', 'Read');
              yield { type: 'result', text: 'done' };
            } finally {
              stop.abort();
            }
          },
        };
        return { push() {}, end() {}, events, abort() {} };
      },
    };
    insertMessage('ledger-row', 'task', { prompt: 'send something' });
    await runPollLoop({ provider, providerName: 'ledger', cwd: testCwd, stopSignal: stop.signal });
    expect(effects()).toEqual([{ name: 'mcp__nanoclaw__send_message', status: 'finished', message_id: 'ledger-row' }]);
  });

  it('seals a call the crashed container left open as outcome_unknown, reports it, and names it in the retry prompt without running it', async () => {
    const exits: number[] = [];
    const gate: { release?: () => void } = {};
    const crashing: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(input): AgentQuery {
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: 'ledger-crash' };
            await emitTool(input, 'start', 'call-mail', 'mcp__mail__send_email');
            await new Promise<void>((resolve) => {
              gate.release = resolve;
            });
            throw new Error('container killed while the tool ran');
          },
        };
        return { push() {}, end() {}, events, abort() {} };
      },
    };
    insertMessage('mail-task', 'task', { prompt: 'email the report' });
    const first = runPollLoop({
      provider: crashing,
      providerName: 'ledger',
      cwd: testCwd,
      exitProcess: (code) => exits.push(code),
    });
    await waitFor(() => gate.release !== undefined);
    expect(effects()).toEqual([{ name: 'mcp__mail__send_email', status: 'started', message_id: 'mail-task' }]);
    gate.release?.();
    await first;

    getInboundDb().prepare("UPDATE messages_in SET tries = 1 WHERE id = 'mail-task'").run();
    const prompts: string[] = [];
    const stop = new AbortController();
    const retry: AgentProvider = {
      supportsNativeSlashCommands: false,
      isSessionInvalid: () => false,
      query(input): AgentQuery {
        prompts.push(input.prompt);
        const events: AsyncIterable<ProviderEvent> = {
          async *[Symbol.asyncIterator]() {
            try {
              yield { type: 'init', continuation: 'ledger-retry' };
              yield { type: 'result', text: 'checked first' };
            } finally {
              stop.abort();
            }
          },
        };
        return { push() {}, end() {}, events, abort() {} };
      },
    };
    await runPollLoop({ provider: retry, providerName: 'ledger', cwd: testCwd, stopSignal: stop.signal });

    expect(effects()).toEqual([{ name: 'mcp__mail__send_email', status: 'outcome_unknown', message_id: 'mail-task' }]);
    expect(prompts[0]).toContain('outcome is unknown');
    expect(prompts[0]).toContain('mcp__mail__send_email');
    const reported = readStructuredEvents(pendingDir).filter((row) => row.kind === 'agent.tool-outcome-unknown');
    expect(reported).toHaveLength(1);
    expect(reported[0].detail).toMatchObject({ toolName: 'mcp__mail__send_email', messageId: 'mail-task' });
    expect(ackStatusOf('mail-task')).toBe('completed');
  });
});
