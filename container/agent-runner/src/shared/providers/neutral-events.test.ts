import { describe, expect, it } from 'bun:test';

import {
  ClaudeNeutralEventTranslator,
  CodexNeutralEventTranslator,
  mcpToolName,
  type NeutralAgentEvent,
} from './neutral-events.js';

function clock(): () => string {
  let tick = 0;
  return () => `2026-10-30T00:00:0${tick++}.000Z`;
}

const summary = (events: readonly NeutralAgentEvent[]) =>
  events.map((event) =>
    event.type === 'tool_execution_end'
      ? `${event.type}:${event.toolName}:${event.status}:${event.startedAt}`
      : event.type === 'turn_end'
        ? `${event.type}:${event.outcome}`
        : event.type,
  );

describe('Claude neutral events', () => {
  it('reports a dispatched tool at its end with the dispatch time, and the turn around it', () => {
    const translator = new ClaudeNeutralEventTranslator(clock());
    const events = [
      ...translator.translate({ kind: 'query-start' }, 'turn-1'),
      ...translator.translate(
        { kind: 'tool-dispatched', toolUseId: 'u1', toolName: 'Bash', input: { command: 'ls' } },
        'turn-1',
      ),
      ...translator.translate(
        {
          kind: 'tool-finished',
          hookEventName: 'PostToolUse',
          toolUseId: 'u1',
          toolName: 'Bash',
          input: { command: 'ls' },
          response: 'ok',
        },
        'turn-1',
      ),
      ...translator.translate({ kind: 'result', isError: false, usage: { tokensIn: 10, tokensOut: 2 } }, 'turn-1'),
    ];
    expect(summary(events)).toEqual([
      'turn_start',
      'tool_execution_start',
      'tool_execution_end:Bash:success:2026-10-30T00:00:01.000Z',
      'turn_end:success',
    ]);
    expect(events[1]).toMatchObject({ toolCallId: 'u1', toolName: 'Bash', input: { command: 'ls' }, turnId: 'turn-1' });
    expect(events[2]).toMatchObject({ turnId: 'turn-1', provider: 'claude', input: { command: 'ls' }, output: 'ok' });
    expect(events[3]).toMatchObject({ usage: { inputTokens: 10, outputTokens: 2 } });
  });

  it('never reports a call its PreToolUse blocked, and ends interrupted calls as failures', () => {
    const translator = new ClaudeNeutralEventTranslator(clock());
    translator.translate({ kind: 'query-start' }, null);
    expect(
      translator.translate(
        {
          kind: 'tool-finished',
          hookEventName: 'PostToolUseFailure',
          toolUseId: 'b1',
          toolName: 'Bash',
          input: {},
          response: 'x',
        },
        null,
      ),
    ).toEqual([]);
    translator.translate(
      { kind: 'tool-dispatched', toolUseId: 'u1', toolName: 'mcp__nanoclaw__send_message', input: {} },
      null,
    );
    const end = translator.translate({ kind: 'stream-end', outcome: 'interrupted' }, null);
    expect(summary(end)).toEqual([
      'tool_execution_end:mcp__nanoclaw__send_message:failure:2026-10-30T00:00:02.000Z',
      'turn_end:interrupted',
    ]);
    expect(translator.translate({ kind: 'result', isError: true }, null)).toEqual([]);
  });

  it('reports a failed tool from PostToolUseFailure and a call without an id at once', () => {
    const translator = new ClaudeNeutralEventTranslator(clock());
    translator.translate({ kind: 'tool-dispatched', toolUseId: 'u1', toolName: 'Read', input: {} }, null);
    const failed = translator.translate(
      {
        kind: 'tool-finished',
        hookEventName: 'PostToolUseFailure',
        toolUseId: 'u1',
        toolName: 'Read',
        input: {},
        response: 'denied',
      },
      null,
    );
    expect(summary(failed)).toEqual(['tool_execution_end:Read:failure:2026-10-30T00:00:00.000Z']);
    expect(summary(translator.translate({ kind: 'tool-dispatched', toolName: 'Grep', input: {} }, null))).toEqual([
      'tool_execution_end:Grep:success:2026-10-30T00:00:02.000Z',
    ]);
  });
});

describe('Codex neutral events', () => {
  const mcpItem = (id: string | undefined, extra: Record<string, unknown> = {}) => ({
    id,
    type: 'mcpToolCall',
    server: 'nanoclaw',
    tool: 'write_feed_score',
    ...extra,
  });

  it('mints the same mcp__<server>__<tool> name the Claude SDK hooks see, sanitizing the server', () => {
    expect(mcpToolName('nanoclaw', 'write_feed_score')).toBe('mcp__nanoclaw__write_feed_score');
    expect(mcpToolName('nowledge-mem.local', 'memory_add')).toBe('mcp__nowledge-mem_local__memory_add');
  });

  it('reports one call when an item arrives as both started and completed', () => {
    const translator = new CodexNeutralEventTranslator(clock());
    const events = [
      ...translator.translate({ method: 'nanoclaw/turn-started' }, 't'),
      ...translator.translate({ method: 'turn/started', params: {} }, 't'),
      ...translator.translate({ method: 'item/started', params: { item: mcpItem('item-7') } }, 't'),
      ...translator.translate(
        { method: 'item/completed', params: { item: mcpItem('item-7', { status: 'completed' }) } },
        't',
      ),
      ...translator.translate(
        { method: 'item/completed', params: { item: mcpItem('item-7', { status: 'completed' }) } },
        't',
      ),
      ...translator.translate({ method: 'nanoclaw/turn-ended', outcome: 'success', usage: null }, 't'),
    ];
    expect(summary(events)).toEqual([
      'turn_start',
      'tool_execution_start',
      'tool_execution_end:mcp__nanoclaw__write_feed_score:success:2026-10-30T00:00:02.000Z',
      'turn_end:success',
    ]);
    expect(events[1]).toMatchObject({ toolCallId: 'item-7', toolName: 'mcp__nanoclaw__write_feed_score' });
    expect(events[2]).toMatchObject({ input: null, provider: 'codex' });
  });

  it('reports every sighting of an item without an id, and a started-only call at turn end', () => {
    const translator = new CodexNeutralEventTranslator(clock());
    const noId = [
      ...translator.translate({ method: 'item/started', params: { item: mcpItem(undefined) } }, null),
      ...translator.translate({ method: 'item/completed', params: { item: mcpItem(undefined) } }, null),
    ];
    expect(noId).toHaveLength(2);
    translator.translate({ method: 'item/started', params: { item: mcpItem('item-9') } }, null);
    expect(summary(translator.translate({ method: 'nanoclaw/turn-ended', outcome: 'interrupted' }, null))).toEqual([
      'tool_execution_end:mcp__nanoclaw__write_feed_score:failure:2026-10-30T00:00:02.000Z',
      'turn_end:interrupted',
    ]);
  });

  it('ignores items that are not MCP tool calls and malformed payloads', () => {
    const translator = new CodexNeutralEventTranslator(clock());
    for (const item of [
      undefined,
      null,
      'agentMessage',
      { type: 'agentMessage', text: 'hi' },
      { type: 'fileChange' },
    ]) {
      expect(
        translator.translate({ method: 'item/completed', params: { item } as Record<string, unknown> }, null),
      ).toEqual([]);
    }
    expect(translator.translate({ method: 'thread/tokenUsage/updated', params: {} }, null)).toEqual([]);
  });

  it('marks a failed MCP item as a failure', () => {
    const translator = new CodexNeutralEventTranslator(clock());
    const [event] = translator.translate(
      { method: 'item/completed', params: { item: mcpItem('item-1', { status: 'failed', error: { message: 'x' } }) } },
      null,
    );
    expect(event).toMatchObject({ type: 'tool_execution_end', status: 'failure' });
  });
});

describe('Codex native tool items', () => {
  const item = (type: string, id: string | undefined, extra: Record<string, unknown> = {}) => ({ id, type, ...extra });

  it.each([
    ['commandExecution', 'Bash'],
    ['fileChange', 'Edit'],
    ['webSearch', 'WebSearch'],
  ])('reports a %s item as a %s call from start to end', (type, toolName) => {
    const translator = new CodexNeutralEventTranslator(clock());
    const start = translator.translate({ method: 'item/started', params: { item: item(type, 'i1') } }, 't');
    const end = translator.translate(
      { method: 'item/completed', params: { item: item(type, 'i1', { status: 'completed' }) } },
      't',
    );
    expect(start).toMatchObject([{ type: 'tool_execution_start', toolCallId: 'i1', toolName, input: null }]);
    expect(end).toMatchObject([{ type: 'tool_execution_end', toolCallId: 'i1', toolName, status: 'success' }]);
  });

  it('marks a failed, declined or non-zero-exit item as a failure', () => {
    for (const extra of [{ status: 'failed' }, { status: 'declined' }, { status: 'completed', exitCode: 2 }]) {
      const translator = new CodexNeutralEventTranslator(clock());
      translator.translate({ method: 'item/started', params: { item: item('commandExecution', 'c1') } }, null);
      const [end] = translator.translate(
        { method: 'item/completed', params: { item: item('commandExecution', 'c1', extra) } },
        null,
      );
      expect(end).toMatchObject({ type: 'tool_execution_end', status: 'failure' });
    }
    const ok = new CodexNeutralEventTranslator(clock());
    ok.translate({ method: 'item/started', params: { item: item('commandExecution', 'c2') } }, null);
    const succeeded = item('commandExecution', 'c2', { status: 'completed', exitCode: 0 });
    expect(ok.translate({ method: 'item/completed', params: { item: succeeded } }, null)).toMatchObject([
      { status: 'success' },
    ]);
  });

  it('closes a started native item as a failure at turn end and reports each call once', () => {
    const translator = new CodexNeutralEventTranslator(clock());
    translator.translate({ method: 'item/started', params: { item: item('webSearch', 'w1') } }, null);
    translator.translate({ method: 'item/started', params: { item: item('webSearch', 'w1') } }, null);
    expect(summary(translator.translate({ method: 'nanoclaw/turn-ended', outcome: 'interrupted' }, null))).toEqual([
      'tool_execution_end:WebSearch:failure:2026-10-30T00:00:00.000Z',
      'turn_end:interrupted',
    ]);
  });

  it('does not report a native item that has no id, and never carries command text or output', () => {
    const translator = new CodexNeutralEventTranslator(clock());
    expect(
      translator.translate({ method: 'item/started', params: { item: item('commandExecution', undefined) } }, null),
    ).toEqual([]);
    const withPayload = item('commandExecution', 'c1', { command: 'cat secret', aggregatedOutput: 'token' });
    const [start] = translator.translate({ method: 'item/started', params: { item: withPayload } }, null);
    const [end] = translator.translate({ method: 'item/completed', params: { item: withPayload } }, null);
    expect(JSON.stringify([start, end])).not.toContain('secret');
    expect(JSON.stringify([start, end])).not.toContain('token');
  });
});
