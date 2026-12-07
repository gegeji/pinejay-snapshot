import { describe, it, expect, beforeEach, afterEach } from 'bun:test';

import { initTestSessionDb, closeSessionDb, getInboundDb, getOutboundDb } from './db/connection.js';
import { getUndeliveredMessages, writeMessageOut } from './db/messages-out.js';
import { getPendingMessages } from './db/messages-in.js';
import {
  getContinuation,
  listSavedContinuations,
  rememberContinuationForResume,
  setContinuation,
} from './db/session-state.js';
import { MockProvider } from '../shared/providers/mock.js';
import type {
  AgentProvider,
  AgentQuery,
  CompactInput,
  CompactOutcome,
  ProviderEvent,
  QueryInput,
} from '../shared/providers/types.js';
import { runPollLoop } from './poll-loop.js';

beforeEach(() => {
  initTestSessionDb();
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('discord-test', 'Discord Test', 'channel', 'discord', 'chan-1', NULL)`,
    )
    .run();
});

afterEach(async () => {
  await stopRunningLoops();
  closeSessionDb();
});

function insertMessage(
  id: string,
  content: object,
  opts?: { platformId?: string; channelType?: string; threadId?: string },
) {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, content)
       VALUES (?, 'chat', datetime('now'), 'pending', ?, ?, ?, ?)`,
    )
    .run(id, opts?.platformId ?? null, opts?.channelType ?? null, opts?.threadId ?? null, JSON.stringify(content));
}

function insertTask(id: string, content: object) {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, content)
       VALUES (?, 'task', datetime('now'), 'pending', ?)`,
    )
    .run(id, JSON.stringify(content));
}

function writeConfirmationCard(questionId: string): void {
  writeMessageOut({
    id: questionId,
    kind: 'chat-sdk',
    platform_id: 'chan-1',
    channel_type: 'discord',
    content: JSON.stringify({
      type: 'ask_question',
      questionId,
      title: '确认记录',
      question: '2026-03-02 12:30，阅读，30 分钟',
      options: [
        { label: '是，记录', selectedLabel: '是，记录', value: 'record' },
        { label: '否，修改', selectedLabel: '否，修改', value: 'revise' },
      ],
    }),
  });
}

function insertSystemRow(id: string, content: object): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, content)
       VALUES (?, 'system', datetime('now'), 'pending', 'chan-1', 'discord', ?)`,
    )
    .run(id, JSON.stringify(content));
}

describe('late ask_user_question answers', () => {
  it.each(['record', 'revise'])('runs a turn for a late %s click with the original card', async (selected) => {
    writeConfirmationCard('msg-late-card');
    insertSystemRow('qr-msg-late-card-1', {
      type: 'question_response',
      questionId: 'msg-late-card',
      selectedOption: selected,
      userId: 'u-1',
    });
    const prompts: string[] = [];
    const provider = new MockProvider({}, (prompt) => {
      prompts.push(prompt);
      return '<message to="discord-test">handled</message>';
    });
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 2000);

    await waitFor(() => getUndeliveredMessages().some((m) => m.id !== 'msg-late-card'), 2000);
    controller.abort();

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('[QUESTION RESPONSE]');
    expect(prompts[0]).toContain('questionId: msg-late-card');
    expect(prompts[0]).toContain(`selected value: ${selected}`);
    expect(prompts[0]).toContain(selected === 'record' ? 'selected option: 是，记录' : 'selected option: 否，修改');
    expect(prompts[0]).toContain('2026-03-02 12:30，阅读，30 分钟');
    expect(getPendingMessages()).toHaveLength(0);

    await loopPromise.catch(() => {});
  });

  it('keeps other system rows out of the turn', async () => {
    insertSystemRow('sys-other', { action: 'register_group', status: 'success', result: null });
    const prompts: string[] = [];
    const provider = new MockProvider({}, (prompt) => {
      prompts.push(prompt);
      return '<message to="discord-test">unexpected</message>';
    });
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 2000);

    await sleep(600);
    controller.abort();

    expect(prompts).toHaveLength(0);
    expect(getPendingMessages().map((m) => m.id)).toEqual(['sys-other']);

    await loopPromise.catch(() => {});
  });
});

describe('poll loop integration', () => {
  it('should pick up a message, process it, and write a response', async () => {
    insertMessage(
      'm1',
      { sender: 'Alice', text: 'What is the meaning of life?' },
      { platformId: 'chan-1', channelType: 'discord', threadId: 'thread-1' },
    );

    const provider = new MockProvider({}, () => '<message to="discord-test">42</message>');

    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 2000);

    await waitFor(() => getUndeliveredMessages().length > 0, 2000);
    controller.abort();

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0].content).text).toBe('42');
    expect(out[0].platform_id).toBe('chan-1');
    expect(out[0].channel_type).toBe('discord');
    expect(out[0].in_reply_to).toBe('m1');

    const pending = getPendingMessages();
    expect(pending).toHaveLength(0);

    await loopPromise.catch(() => {});
  });

  it('should process multiple messages in a batch', async () => {
    insertMessage('m1', { sender: 'Alice', text: 'Hello' });
    insertMessage('m2', { sender: 'Bob', text: 'World' });

    const provider = new MockProvider({}, () => '<message to="discord-test">Got both messages</message>');
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 2000);

    await waitFor(() => getUndeliveredMessages().length > 0, 2000);
    controller.abort();

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0].content).text).toBe('Got both messages');

    await loopPromise.catch(() => {});
  });

  it('should process messages arriving after loop starts', async () => {
    const provider = new MockProvider({}, () => '<message to="discord-test">Processed</message>');
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 3000);

    await sleep(200);
    insertMessage('m-late', { sender: 'Charlie', text: 'Late arrival' });

    await waitFor(() => getUndeliveredMessages().length > 0, 2000);
    controller.abort();

    const out = getUndeliveredMessages();
    expect(out.length).toBeGreaterThanOrEqual(1);

    await loopPromise.catch(() => {});
  });

  it('delivers plain final text for backend tasks without the suppress-result flag', async () => {
    insertTask('regular-task', { kind: 'reminder', prompt: 'send a reminder' });

    const provider = new MockProvider({}, () => 'Plain reminder text');

    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 2000);

    await waitFor(() => getUndeliveredMessages().length > 0, 2000);
    controller.abort();

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0].content).text).toBe('Plain reminder text');

    await loopPromise.catch(() => {});
  });

  it('suppresses plain final text for backend tasks that opt out of result delivery', async () => {
    insertTask('feed-hourly', { kind: 'hourly_score', prompt: '', suppress_result_text: true });

    const provider = new MockProvider({}, () => 'No instructions provided.');

    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 800);

    await waitFor(() => getPendingMessages().length === 0, 800);
    await sleep(100);
    controller.abort();

    expect(getUndeliveredMessages()).toHaveLength(0);

    await loopPromise.catch(() => {});
  });

  it('does not report no output when the reply was sent via an MCP tool and the final result is empty', async () => {
    insertMessage(
      'm1',
      { sender: 'Alice', text: 'tell me about her' },
      { platformId: 'chan-1', channelType: 'discord', threadId: 'thread-1' },
    );

    const provider = new ToolSendThenEmptyProvider('这条线很清楚……');
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 2000);

    await waitFor(() => getPendingMessages().length === 0, 2000);
    await sleep(50);
    controller.abort();

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0].content).text).toBe('这条线很清楚……');
    expect(out.some((m) => JSON.parse(m.content).agent_error === true)).toBe(false);

    await loopPromise.catch(() => {});
  });

  it('bare text with no routing produces no outbound messages (scratchpad only)', async () => {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('extra-dest', 'Extra', 'channel', 'slack', 'chan-extra', NULL)`,
      )
      .run();
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, content)
         VALUES ('m1', 'chat', datetime('now'), 'pending', ?)`,
      )
      .run(JSON.stringify({ sender: 'Alice', text: 'hello' }));

    const provider = new MockProvider({}, () => 'I am thinking about this...');
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 2000);

    await waitFor(() => getPendingMessages().length === 0, 2000);
    await sleep(50);
    controller.abort();

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(0);

    await loopPromise.catch(() => {});
  });

  it('unknown destination is dropped, valid destination is sent', async () => {
    insertMessage('m1', { sender: 'Alice', text: 'hi' }, { platformId: 'chan-1', channelType: 'discord' });

    const provider = new MockProvider(
      {},
      () => '<message to="nonexistent">dropped</message><message to="discord-test">delivered</message>',
    );
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 2000);

    await waitFor(() => getUndeliveredMessages().length > 0, 2000);
    controller.abort();

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0].content).text).toBe('delivered');
    expect(out[0].platform_id).toBe('chan-1');

    await loopPromise.catch(() => {});
  });

  it('multiple <message> blocks each produce an outbound message', async () => {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('slack-test', 'Slack Test', 'channel', 'slack', 'chan-2', NULL)`,
      )
      .run();

    insertMessage('m1', { sender: 'Alice', text: 'broadcast' }, { platformId: 'chan-1', channelType: 'discord' });

    const provider = new MockProvider(
      {},
      () => '<message to="discord-test">for discord</message><message to="slack-test">for slack</message>',
    );
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 2000);

    await waitFor(() => getUndeliveredMessages().length >= 2, 2000);
    controller.abort();

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(2);
    const discord = out.find((m) => m.platform_id === 'chan-1');
    const slack = out.find((m) => m.platform_id === 'chan-2');
    expect(discord).toBeDefined();
    expect(JSON.parse(discord!.content).text).toBe('for discord');
    expect(slack).toBeDefined();
    expect(JSON.parse(slack!.content).text).toBe('for slack');

    await loopPromise.catch(() => {});
  });

  it('internal tags between message blocks are stripped from scratchpad', async () => {
    insertMessage('m1', { sender: 'Alice', text: 'hi' }, { platformId: 'chan-1', channelType: 'discord' });

    const provider = new MockProvider(
      {},
      () =>
        '<internal>thinking about this...</internal><message to="discord-test">answer</message><internal>done thinking</internal>',
    );
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 2000);

    await waitFor(() => getUndeliveredMessages().length > 0, 2000);
    controller.abort();

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0].content).text).toBe('answer');

    await loopPromise.catch(() => {});
  });

  it('handles mixed task + chat batch with correct origin metadata', async () => {
    insertMessage('m-chat', { sender: 'Alice', text: 'check this' }, { platformId: 'chan-1', channelType: 'discord' });
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, content)
         VALUES ('t-task', 'task', datetime('now'), 'pending', 'chan-1', 'discord', ?)`,
      )
      .run(JSON.stringify({ prompt: 'daily check' }));

    const provider = new MockProvider({}, () => '<message to="discord-test">done</message>');
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 2000);

    await waitFor(() => getUndeliveredMessages().length > 0, 2000);
    controller.abort();

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].platform_id).toBe('chan-1');

    await loopPromise.catch(() => {});
  });
});

const runningLoops = new Map<Promise<void>, AbortController>();

async function stopRunningLoops(): Promise<void> {
  for (const stop of runningLoops.values()) stop.abort();
  await Promise.all(runningLoops.keys());
}

async function runPollLoopWithTimeout(
  provider: AgentProvider,
  signal: AbortSignal,
  timeoutMs: number,
  exits: number[] = [],
): Promise<void> {
  const stop = new AbortController();
  const loop = runPollLoop({
    provider,
    providerName: 'mock',
    cwd: '/tmp',
    stopSignal: stop.signal,
    exitProcess: (code) => exits.push(code),
  });
  const settled = loop.then(
    () => {},
    () => {},
  );
  runningLoops.set(settled, stop);
  void settled.then(() => runningLoops.delete(settled));
  return Promise.race([
    loop,
    new Promise<void>((_, reject) => {
      signal.addEventListener('abort', () => {
        stop.abort();
        reject(new Error('aborted'));
      });
    }),
    new Promise<void>((_, reject) =>
      setTimeout(() => {
        stop.abort();
        reject(new Error('timeout'));
      }, timeoutMs),
    ),
  ]);
}

class ToolSendThenEmptyProvider implements AgentProvider {
  readonly supportsNativeSlashCommands = false;

  constructor(private readonly reply: string) {}

  isSessionInvalid(_err: unknown): boolean {
    return false;
  }

  query(_input: QueryInput): AgentQuery {
    const reply = this.reply;
    const events: AsyncIterable<ProviderEvent> = {
      async *[Symbol.asyncIterator]() {
        yield { type: 'activity' };
        yield { type: 'init', continuation: `mock-session-${Date.now()}` };
        writeMessageOut({
          id: `tool-send-${Date.now()}`,
          kind: 'chat',
          platform_id: 'chan-1',
          channel_type: 'discord',
          thread_id: 'thread-1',
          content: JSON.stringify({ text: reply }),
        });
        yield { type: 'result', text: null };
      },
    };
    return {
      push() {},
      end() {},
      events,
      abort() {},
    };
  }
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await sleep(50);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('poll loop — provider error recovery', () => {
  it('writes error to outbound, acks the turn crashed and exits on provider throw', async () => {
    insertMessage('m1', { sender: 'Alice', text: 'trigger error' }, { platformId: 'chan-1', channelType: 'discord' });

    const provider = new ThrowingProvider('API rate limit exceeded');
    const controller = new AbortController();
    const exits: number[] = [];
    const loopPromise = runPollLoopWithTimeout(provider as unknown as MockProvider, controller.signal, 2000, exits);

    await waitFor(() => getUndeliveredMessages().length > 0 && exits.length > 0, 2000);
    controller.abort();

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0].content).text).toContain('Error:');
    expect(JSON.parse(out[0].content).text).toContain('API rate limit exceeded');

    const pending = getPendingMessages();
    expect(pending).toHaveLength(0);
    expect(exits).toEqual([0]);

    await loopPromise.catch(() => {});
  });
});

describe('poll loop — stale session recovery', () => {
  it('clears continuation when provider reports session invalid', async () => {
    setContinuation('mock', 'pre-existing-session');

    insertMessage('m1', { sender: 'Alice', text: 'stale session' }, { platformId: 'chan-1', channelType: 'discord' });

    const provider = new InvalidSessionProvider();
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider as unknown as MockProvider, controller.signal, 2000);

    await waitFor(() => getUndeliveredMessages().length > 0, 2000);
    controller.abort();

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0].content).text).toContain('Error:');

    expect(getContinuation('mock')).toBeUndefined();

    await loopPromise.catch(() => {});
  });
});

class CompactingProvider extends MockProvider {
  readonly compactCalls: CompactInput[] = [];
  constructor(private readonly failWith?: string) {
    super({}, () => '<message to="discord-test">should not run</message>');
  }
  async compactContinuation(input: CompactInput): Promise<CompactOutcome> {
    this.compactCalls.push(input);
    if (this.failWith) throw new Error(this.failWith);
    return { continuation: 'compacted-session-id' };
  }
}

function insertCommand(id: string, text: string): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, content)
       VALUES (?, 'chat', datetime('now'), 'pending', 'chan-1', 'discord', ?)`,
    )
    .run(id, JSON.stringify({ text }));
}

describe('poll loop — /compact command', () => {
  it('continues the same conversation under the compacted continuation', async () => {
    setContinuation('mock', 'existing-session-id');
    insertCommand('m-compact', '/compact');

    const provider = new CompactingProvider();
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 2000);
    await waitFor(() => getUndeliveredMessages().length > 0, 2000);
    controller.abort();

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBe('m-compact');
    expect(JSON.parse(out[0].content)).toEqual({ text: 'Context compacted.' });
    expect(provider.compactCalls.map((c) => [c.continuation, c.cwd])).toEqual([['existing-session-id', '/tmp']]);
    expect(getContinuation('mock')).toBe('compacted-session-id');
    expect(listSavedContinuations('mock')).toEqual([]);
    expect(getPendingMessages()).toHaveLength(0);

    await loopPromise.catch(() => {});
  });

  it('keeps the current conversation when compaction fails', async () => {
    setContinuation('mock', 'existing-session-id');
    insertCommand('m-compact', '/compact');

    const provider = new CompactingProvider('upstream 500');
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 2000);
    await waitFor(() => getUndeliveredMessages().length > 0, 2000);
    controller.abort();

    const text = JSON.parse(getUndeliveredMessages()[0].content).text as string;
    expect(text).toContain('Compaction failed');
    expect(text).toContain('upstream 500');
    expect(getContinuation('mock')).toBe('existing-session-id');

    await loopPromise.catch(() => {});
  });

  it('passes /compact to the turn when the provider compacts natively', async () => {
    setContinuation('mock', 'existing-session-id');
    insertCommand('m-compact', '/compact');

    const prompts: string[] = [];
    const provider = new MockProvider({}, (prompt) => {
      prompts.push(prompt);
      return '<message to="discord-test">native</message>';
    });
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 2000);
    await waitFor(() => prompts.length > 0, 2000);
    controller.abort();

    expect(prompts[0]).toContain('/compact');

    await loopPromise.catch(() => {});
  });
});

describe('poll loop — /clear command', () => {
  it('clears session, writes confirmation, skips query', async () => {
    setContinuation('mock', 'existing-session-id');
    expect(getContinuation('mock')).toBe('existing-session-id');

    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, content)
         VALUES ('m-clear', 'chat', datetime('now'), 'pending', 'chan-1', 'discord', ?)`,
      )
      .run(JSON.stringify({ text: '/clear' }));

    const provider = new MockProvider({}, () => '<message to="discord-test">should not run</message>');
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 2000);

    await waitFor(() => getUndeliveredMessages().length > 0, 2000);
    controller.abort();

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBe('m-clear');
    expect(JSON.parse(out[0].content).text).toBe('Session cleared.');

    expect(getContinuation('mock')).toBeUndefined();
    expect(listSavedContinuations('mock').map((item) => item.id)).toEqual(['existing-session-id']);

    const pending = getPendingMessages();
    expect(pending).toHaveLength(0);

    await loopPromise.catch(() => {});
  });
});

describe('poll loop — /resume command', () => {
  it('switches the active pointer, preserves the outgoing pointer, and skips query', async () => {
    setContinuation('mock', 'current-context');
    rememberContinuationForResume('mock', 'older-context', '2026-07-25T00:00:00.000Z');
    insertMessage('m-resume', { text: '/resume 1' }, { platformId: 'chan-1', channelType: 'discord' });

    let queryCalls = 0;
    const provider = new MockProvider({}, () => {
      queryCalls++;
      return '<message to="discord-test">should not run</message>';
    });
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 2000);

    await waitFor(() => getUndeliveredMessages().length > 0, 2000);
    controller.abort();

    expect(queryCalls).toBe(0);
    expect(getContinuation('mock')).toBe('older-context');
    expect(
      listSavedContinuations('mock')
        .map((item) => item.id)
        .sort(),
    ).toEqual(['current-context', 'older-context']);
    const [reply] = getUndeliveredMessages();
    expect(reply.in_reply_to).toBe('m-resume');
    expect(JSON.parse(reply.content).text).toContain('Resumed context older-contex');

    await loopPromise.catch(() => {});
  });
});

class ThrowingProvider {
  readonly supportsNativeSlashCommands = false;
  private errorMessage: string;

  constructor(errorMessage: string) {
    this.errorMessage = errorMessage;
  }

  isSessionInvalid(): boolean {
    return false;
  }

  query(_input: { prompt: string; cwd: string }) {
    const errorMessage = this.errorMessage;
    return {
      push() {},
      end() {},
      abort() {},
      events: (async function* () {
        throw new Error(errorMessage);
      })(),
    };
  }
}

class InvalidSessionProvider {
  readonly supportsNativeSlashCommands = false;

  isSessionInvalid(): boolean {
    return true;
  }

  query(_input: { prompt: string; cwd: string }) {
    return {
      push() {},
      end() {},
      abort() {},
      events: (async function* () {
        yield { type: 'init' as const, continuation: 'doomed-session' };
        throw new Error('session not found');
      })(),
    };
  }
}
