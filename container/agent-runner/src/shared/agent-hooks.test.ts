import { describe, expect, it } from 'vitest';

import type { HookFailure } from '@shared/hook-categories.js';

import {
  BEFORE_AGENT_START_EMPTY,
  BEFORE_AGENT_START_FAILED,
  emitNeutralEvent,
  matchContainerCommands,
  parseSlashCommand,
  pipelineKindSet,
  runAgentBeforeSettle,
  runBeforeAgentStart,
  runBeforeResultDelivery,
  runContainerCommand,
  type ContainerCommand,
  type NeutralAgentEvent,
} from './agent-hooks.js';
import type { MessageInRow } from '../core/db/messages-in.js';

function row(id: string, text: string, kind = 'chat'): MessageInRow {
  return {
    id,
    seq: null,
    kind,
    timestamp: '2026-10-30T00:00:00Z',
    status: 'pending',
    process_after: null,
    recurrence: null,
    series_id: null,
    tries: 0,
    trigger: 1,
    platform_id: null,
    channel_type: null,
    thread_id: null,
    content: JSON.stringify({ text }),
  } as MessageInRow;
}

const userText = (message: MessageInRow): string | null =>
  message.kind === 'chat' ? ((JSON.parse(message.content) as { text?: string }).text ?? '') : null;

const never = () => new Promise<never>(() => undefined);

describe('slash commands', () => {
  it('parses the first token without a bot suffix, lower-cased', () => {
    expect(parseSlashCommand('  /Resume@my_bot 2 extra')).toEqual({ name: 'resume', args: '2 extra' });
    expect(parseSlashCommand('hello /resume')).toBeNull();
    expect(parseSlashCommand('/')).toBeNull();
  });

  it('matches only registered commands on user rows', () => {
    const commands = new Map([['resume', { owner: 'resume', command: { name: 'resume', handle: () => undefined } }]]);
    const rows = [row('1', '/resume'), row('2', '/unknown'), row('3', '/resume', 'pipeline_response')];
    const { matched, rest } = matchContainerCommands(commands, rows, userText);
    expect(matched.map((entry) => entry.message.id)).toEqual(['1']);
    expect(rest.map((message) => message.id)).toEqual(['2', '3']);
  });

  it('runs a matched command with the batch routing and continuation, and reports a failing one', async () => {
    const routing = { platformId: 'p', channelType: 'telegram', threadId: null, inReplyTo: 'a' };
    let adopted: string | undefined = 'unset';
    const seen: string[] = [];
    const command = (name: string, handle: ContainerCommand['handle']) => ({
      owner: 'ext',
      command: { name, handle } as ContainerCommand,
    });
    const commands = new Map([
      [
        'switch',
        command('switch', ({ args, routing: batchRouting, continuation }) => {
          seen.push(`${args}:${batchRouting.channelType}:${continuation.provider}:${continuation.current}`);
          continuation.adopt('next');
        }),
      ],
      [
        'broken',
        command('broken', () => {
          throw new Error('broke');
        }),
      ],
    ]);
    const { matched } = matchContainerCommands(commands, [row('b', '/switch 2'), row('d', '/broken')], userText);
    const failures: HookFailure[] = [];
    const context = {
      routing,
      continuation: { provider: 'claude', current: 'old', adopt: (value: string | undefined) => (adopted = value) },
    };
    expect(await runContainerCommand(matched[0]!, context, (failure) => failures.push(failure))).toBe(true);
    expect(await runContainerCommand(matched[1]!, context, (failure) => failures.push(failure))).toBe(false);
    expect(seen).toEqual(['2:telegram:claude:old']);
    expect(adopted).toBe('next');
    expect(failures.map((failure) => [failure.hook, failure.owner])).toEqual([['command', 'ext']]);
  });
});

describe('input_kind', () => {
  it('collects pipeline kinds from every declaration', () => {
    expect(
      [
        ...pipelineKindSet([
          { name: 'a', kinds: ['x', 'y'] },
          { name: 'b', kinds: ['y', 'z'] },
        ]),
      ].sort(),
    ).toEqual(['x', 'y', 'z']);
  });
});

describe('before_agent_start', () => {
  const routing = { platformId: null, channelType: null, threadId: null, inReplyTo: null };
  const context = { batch: [row('1', 'hi')], routing };

  it('awaits handlers in order, collects context and annotations, and stops at the first stop', async () => {
    const order: string[] = [];
    const outcome = await runBeforeAgentStart(
      [
        {
          owner: 'a',
          name: 'one',
          handle: async () => {
            order.push('a');
            return { decision: 'continue', context: ['from a'], annotations: { anchor: 'a' } };
          },
        },
        {
          owner: 'b',
          name: 'two',
          handle: () => {
            order.push('b');
            return { decision: 'continue', context: ['from b'], annotations: { anchor: 'b', more: 1 } };
          },
        },
      ],
      context,
      () => undefined,
    );
    expect(order).toEqual(['a', 'b']);
    expect(outcome).toEqual({
      decision: 'continue',
      batch: context.batch,
      context: ['from a', 'from b'],
      annotations: { anchor: 'b', more: 1 },
    });

    const stopped = await runBeforeAgentStart(
      [
        { owner: 'a', name: 'stop', handle: () => ({ decision: 'stop', reason: 'ingest failed' }) },
        {
          owner: 'b',
          name: 'never',
          handle: () => {
            order.push('after-stop');
            return undefined;
          },
        },
      ],
      context,
      () => undefined,
    );
    expect(stopped).toEqual({ decision: 'stop', reason: 'ingest failed', owner: 'a' });
    expect(order).not.toContain('after-stop');
  });

  it('passes a narrowed or rewritten batch on, and stops when no row is left', async () => {
    const batch = [row('1', 'hi'), row('2', 'task', 'task')];
    const seenBy: string[][] = [];
    const outcome = await runBeforeAgentStart(
      [
        { owner: 'a', name: 'gate', handle: ({ batch: rows }) => ({ decision: 'continue', batch: rows.slice(0, 1) }) },
        {
          owner: 'b',
          name: 'see',
          handle: ({ batch: rows }) => {
            seenBy.push(rows.map((message) => message.id));
            return undefined;
          },
        },
      ],
      { batch, routing },
      () => undefined,
    );
    expect(outcome.decision === 'continue' && outcome.batch.map((message) => message.id)).toEqual(['1']);
    expect(seenBy).toEqual([['1']]);
    const emptied = await runBeforeAgentStart(
      [{ owner: 'a', name: 'gate', handle: () => ({ decision: 'continue', batch: [] }) }],
      { batch, routing },
      () => undefined,
    );
    expect(emptied).toEqual({ decision: 'stop', reason: BEFORE_AGENT_START_EMPTY, owner: 'a' });
  });

  it('waits without a limit when a handler declares a null timeout', async () => {
    const outcome = await runBeforeAgentStart(
      [
        {
          owner: 'a',
          name: 'script',
          timeoutMs: null,
          handle: () => new Promise((resolve) => setTimeout(() => resolve(undefined), 20)),
        },
      ],
      context,
      () => undefined,
    );
    expect(outcome.decision).toBe('continue');
  });

  it('stops the batch when a handler throws or times out', async () => {
    const failures: HookFailure[] = [];
    const thrown = await runBeforeAgentStart(
      [
        {
          owner: 'a',
          name: 'broken',
          handle: () => {
            throw new Error('x');
          },
        },
      ],
      context,
      (failure) => failures.push(failure),
    );
    expect(thrown).toEqual({ decision: 'stop', reason: BEFORE_AGENT_START_FAILED, owner: 'a' });
    const timedOut = await runBeforeAgentStart(
      [{ owner: 'b', name: 'slow', timeoutMs: 10, handle: () => never() }],
      context,
      (failure) => failures.push(failure),
    );
    expect(timedOut).toEqual({ decision: 'stop', reason: BEFORE_AGENT_START_FAILED, owner: 'b' });
    expect(failures.map((failure) => failure.reason)).toEqual(['error', 'timeout']);
  });
});

describe('agent_before_settle and before_result_delivery', () => {
  const batch = [row('1', 'hi')];

  it('retries on the first retry and settles when a handler fails', async () => {
    const failures: HookFailure[] = [];
    expect(
      await runAgentBeforeSettle(
        [
          {
            owner: 'a',
            name: 'broken',
            handle: () => {
              throw new Error('x');
            },
          },
          { owner: 'b', name: 'receipt', handle: () => ({ decision: 'retry', reason: 'missing receipt' }) },
        ],
        { batch, outcome: 'success', resultText: 'ok', cancelledTaskId: null },
        (failure) => failures.push(failure),
      ),
    ).toEqual({ decision: 'retry', reason: 'missing receipt', owner: 'b', messageIds: ['1'] });
    expect(
      await runAgentBeforeSettle(
        [
          {
            owner: 'a',
            name: 'broken',
            handle: () => {
              throw new Error('x');
            },
          },
        ],
        { batch, outcome: 'success', resultText: 'ok', cancelledTaskId: null },
        () => undefined,
      ),
    ).toEqual({ decision: 'settle' });
    expect(failures).toHaveLength(1);
  });

  it('retries only the named rows of the batch, and settles when none of them is in it', async () => {
    const twoRows = [row('1', 'hi'), row('2', 'task', 'task')];
    const settle = (messageIds: string[]) =>
      runAgentBeforeSettle(
        [{ owner: 'audit', name: 'receipt', handle: () => ({ decision: 'retry', reason: 'missing', messageIds }) }],
        { batch: twoRows, outcome: 'success', resultText: null, cancelledTaskId: null },
        () => undefined,
      );
    expect(await settle(['2', 'elsewhere'])).toEqual({
      decision: 'retry',
      reason: 'missing',
      owner: 'audit',
      messageIds: ['2'],
    });
    expect(await settle(['elsewhere'])).toEqual({ decision: 'settle' });
  });

  it('suppresses on the first suppress and delivers when a handler fails or times out', async () => {
    expect(
      await runBeforeResultDelivery(
        [{ owner: 'learning', name: 'dup', handle: () => ({ decision: 'suppress', reason: 'already delivered' }) }],
        { batch, text: 'x', visibleOutbound: [] },
        () => undefined,
      ),
    ).toEqual({ decision: 'suppress', reason: 'already delivered', owner: 'learning' });
    expect(
      await runBeforeResultDelivery(
        [{ owner: 'learning', name: 'slow', timeoutMs: 10, handle: () => never() }],
        { batch, text: 'x', visibleOutbound: [] },
        () => undefined,
      ),
    ).toEqual({ decision: 'deliver' });
  });
});

describe('neutral events', () => {
  it('delivers each event to its own observers in order and survives a failing observer', async () => {
    const seen: string[] = [];
    const failures: HookFailure[] = [];
    const observers = [
      {
        owner: 'a',
        name: 'start',
        type: 'turn_start' as const,
        handle: () => void seen.push('a:start'),
      },
      {
        owner: 'a',
        name: 'tool',
        type: 'tool_execution_end' as const,
        handle: () => {
          throw new Error('x');
        },
      },
      {
        owner: 'b',
        name: 'tool',
        type: 'tool_execution_end' as const,
        handle: (event: NeutralAgentEvent) =>
          void seen.push(`b:${event.type === 'tool_execution_end' ? event.toolName : ''}`),
      },
    ];
    await emitNeutralEvent(observers, { type: 'turn_start', turnId: 't', provider: 'claude', at: 'now' }, () => {});
    await emitNeutralEvent(
      observers,
      {
        type: 'tool_execution_end',
        turnId: 't',
        provider: 'codex',
        at: 'now',
        toolCallId: 'c1',
        toolName: 'send_file',
        input: {},
        output: {},
        status: 'success',
        startedAt: 'now',
      },
      (failure) => failures.push(failure),
    );
    expect(seen).toEqual(['a:start', 'b:send_file']);
    expect(failures.map((failure) => [failure.owner, failure.hook])).toEqual([['a', 'tool_execution_end']]);
  });
});
