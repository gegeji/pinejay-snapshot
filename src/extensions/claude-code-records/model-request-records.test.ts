import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseClaudeJsonl } from '../../core/runtime-board/claude-transcript.js';
import { installSessionRecordAdapters } from '../../core/runtime-board/session-record-adapters.js';
import { bindTraceToTurns, budgetTurnTrace } from '../../core/runtime-board/turn-trace.js';
import { claudeModelRequestAdapter } from './model-request-records.js';

const base = { sessionId: 'synthetic', version: '2.1.400' };
const line = (fields: Record<string, unknown>): string => JSON.stringify({ ...base, ...fields });

const shape = (at: string, systemText = 'You are a synthetic agent.', extra: Record<string, unknown> = {}) =>
  line({
    type: 'api-request-shape',
    shapeHash: 'shape-1',
    timestamp: at,
    shape: {
      system: [{ type: 'text', text: systemText }],
      tools: [
        { name: 'Bash', description: 'run', input_schema: {} },
        { name: 'Read', description: 'read', input_schema: {} },
      ],
      ...extra,
    },
  });
const blob = (hash: string, role: string, content: unknown) =>
  line({ type: 'api-request-blob', hash, message: { role, content } });
const request = (at: string, tail: string[]) =>
  line({
    type: 'api-request',
    id: 'req-1',
    timestamp: at,
    querySource: 'sdk',
    shapeHash: 'shape-1',
    params: { model: 'synthetic-model', betas: [] },
    keep: 0,
    tail,
    cacheControl: [],
    requestDigest: 'digest',
  });
const prompted = (uuid: string, promptId: string, at: string, text: string) =>
  line({
    type: 'user',
    uuid,
    parentUuid: null,
    promptId,
    timestamp: at,
    message: { role: 'user', content: text },
  });
const answer = (uuid: string, parentUuid: string, at: string, text: string) =>
  line({
    type: 'assistant',
    uuid,
    parentUuid,
    timestamp: at,
    requestId: 'req-1',
    message: { id: 'msg-1', role: 'assistant', model: 'synthetic-model', content: [{ type: 'text', text }] },
  });

const envelope = (id: string, text: string) =>
  `<message id="${id}" from="Synthetic" time="2026-01-01 10:00:00">${text}</message>`;

describe('model request records', () => {
  beforeEach(() => {
    installSessionRecordAdapters([{ extensionId: 'claude-code-records', adapter: claudeModelRequestAdapter }]);
  });
  afterEach(() => installSessionRecordAdapters([]));

  function scheduledFile(): string {
    return [
      prompted(
        'u1',
        'p1',
        '2026-01-01T10:00:00.000Z',
        '[SCHEDULED TASK]\nLocal due time: synthetic\n\nInstructions:\nCheck.',
      ),
      shape('2026-01-01T10:00:01.000Z'),
      blob('h1', 'user', [{ type: 'text', text: 'Check.' }]),
      blob('h2', 'assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }]),
      blob('h3', 'user', [{ type: 'tool_result', tool_use_id: 't1', content: 'a.txt' }]),
      request('2026-01-01T10:00:02.000Z', ['h1', 'h2', 'h3']),
      answer('a1', 'u1', '2026-01-01T10:00:03.000Z', 'Done.'),
      shape('2026-01-01T10:00:09.000Z', 'Trailing shape with nothing after it.'),
    ].join('\n');
  }

  it('reads the three record types into typed items that keep the record', () => {
    const { items, readErrors } = parseClaudeJsonl(scheduledFile());
    expect(readErrors).toEqual([]);
    const semantics = items.flatMap((item) => (item.semantic ? [item.semantic] : []));
    expect(semantics.map((s) => s.type)).toEqual([
      'model_request_shape',
      'model_request_message',
      'model_request_message',
      'model_request_message',
      'model_request',
      'model_request_shape',
    ]);
    expect(semantics[0]).toMatchObject({
      type: 'model_request_shape',
      shapeHash: 'shape-1',
      systemText: 'You are a synthetic agent.',
      toolNames: ['Bash', 'Read'],
    });
    expect(semantics[2]).toMatchObject({
      type: 'model_request_message',
      hash: 'h2',
      role: 'assistant',
      text: '[tool_use Bash]',
    });
    expect(semantics[3]).toMatchObject({ hash: 'h3', text: '[tool_result]' });
    expect(semantics[4]).toMatchObject({
      type: 'model_request',
      requestId: 'req-1',
      model: 'synthetic-model',
      shapeHash: 'shape-1',
      messageHashes: ['h1', 'h2', 'h3'],
      messageCount: 3,
    });
    expect((semantics[4] as { data: Record<string, unknown> }).data.requestDigest).toBe('digest');
    expect(items.find((item) => item.semantic?.type === 'model_request')?.raw).toContain('"requestDigest"');
  });

  it('binds the records written before a scheduled response to its turn', () => {
    const { items } = parseClaudeJsonl(scheduledFile());
    const rows = [{ id: 'task-1', seq: 1, taskDueMs: Date.parse('2026-01-01T10:00:00.000Z') }];
    const binding = bindTraceToTurns(rows, items);
    const bound = binding.byInbound.get('task-1') ?? [];
    expect(bound.map((index) => items[index].semantic?.type ?? items[index].kind)).toEqual([
      'user_message',
      'model_request_shape',
      'model_request_message',
      'model_request_message',
      'model_request_message',
      'model_request',
      'agent_message',
    ]);
    expect(binding.unbound.map((index) => items[index].semantic?.type)).toEqual(['model_request_shape']);
  });

  it('binds the records written before a chat response to its message', () => {
    const text = [
      prompted('u1', 'p1', '2026-01-01T10:00:00.000Z', envelope('msg-1', 'Hello')),
      shape('2026-01-01T10:00:01.000Z'),
      blob('h1', 'user', 'Hello'),
      request('2026-01-01T10:00:02.000Z', ['h1']),
      answer('a1', 'u1', '2026-01-01T10:00:03.000Z', 'Hi.'),
    ].join('\n');
    const { items } = parseClaudeJsonl(text);
    const binding = bindTraceToTurns([{ id: 'msg-1', seq: 1 }], items);
    expect(binding.unbound).toEqual([]);
    expect(binding.byInbound.get('msg-1')).toHaveLength(items.length);
  });

  it('keeps an unrecognised record shape in the generic display', () => {
    const broken = [
      line({
        type: 'api-request-shape',
        shapeHash: 'x',
        timestamp: '2026-01-01T10:00:01.000Z',
        shape: 'not an object',
      }),
      line({ type: 'api-request-blob', hash: 'h', message: { role: 'user' } }),
      line({ type: 'api-request', id: 'r', timestamp: '2026-01-01T10:00:02.000Z', tail: 'oops' }),
    ].join('\n');
    const { items, readErrors } = parseClaudeJsonl(broken);
    expect(readErrors).toEqual([]);
    expect(items.map((item) => item.semantic)).toEqual([
      expect.objectContaining({ type: 'unknown', recordType: 'api-request-shape' }),
      expect.objectContaining({ type: 'unknown', recordType: 'api-request-blob' }),
      expect.objectContaining({ type: 'unknown', recordType: 'api-request' }),
    ]);
  });

  it('shows the records generically when no adapter is installed or the adapter throws', () => {
    for (const adapters of [
      [],
      [
        {
          extensionId: 'failing',
          adapter: {
            provider: 'claude',
            recordTypes: ['api-request-shape', 'api-request-blob', 'api-request'],
            adapt: () => {
              throw new Error('record format changed');
            },
          },
        },
      ],
    ]) {
      installSessionRecordAdapters(adapters);
      const { items, readErrors } = parseClaudeJsonl(scheduledFile());
      expect(readErrors).toEqual([]);
      const unknown = items.filter((item) => item.semantic?.type === 'unknown');
      expect(unknown.map((item) => item.semantic?.type === 'unknown' && item.semantic.recordType)).toEqual([
        'api-request-shape',
        'api-request-blob',
        'api-request-blob',
        'api-request-blob',
        'api-request',
        'api-request-shape',
      ]);
      const rows = [{ id: 'task-1', seq: 1, taskDueMs: Date.parse('2026-01-01T10:00:00.000Z') }];
      const binding = bindTraceToTurns(rows, items);
      expect(binding.unbound).toHaveLength(1);
    }
  });

  it('caps a large shape copy so it cannot crowd out the turn', () => {
    const big = 'x'.repeat(60_000);
    const { items } = parseClaudeJsonl(
      [shape('2026-01-01T10:00:01.000Z', big), answer('a1', 'u0', '2026-01-01T10:00:03.000Z', 'Done.')].join('\n'),
    );
    const { items: kept, omittedItems } = budgetTurnTrace(items);
    expect(omittedItems).toBe(0);
    const copy = kept[0];
    expect(copy.truncated).toBe(true);
    expect(copy.semantic).toMatchObject({ type: 'model_request_shape', toolNames: ['Bash', 'Read'], data: {} });
    expect(JSON.stringify(copy).length).toBeLessThan(40_000);
  });

  it('keeps the response when a request carries many large history copies', () => {
    const copies = Array.from({ length: 40 }, (_, n) => blob(`h${n}`, 'user', 'x'.repeat(60_000)));
    const { items } = parseClaudeJsonl(
      [
        prompted('u0', 'p0', '2026-01-01T10:00:00.000Z', 'Hello'),
        ...copies,
        request('2026-01-01T10:00:01.000Z', []),
        answer('a1', 'u0', '2026-01-01T10:00:03.000Z', 'Done.'),
      ].join('\n'),
    );
    const { items: kept, omittedItems } = budgetTurnTrace(items);
    expect(kept.at(-1)?.kind).toBe('agent_message');
    expect(kept.some((item) => item.semantic?.type === 'model_request')).toBe(true);
    expect(omittedItems).toBeGreaterThan(0);
    expect(kept.length + omittedItems).toBe(items.length);
  });

  const retry = (fields: Record<string, unknown> = {}) =>
    line({
      type: 'system',
      subtype: 'api_error',
      level: 'error',
      error: { message: '429 synthetic rate limit', status: 429 },
      retryInMs: 609,
      retryAttempt: 1,
      maxRetries: 10,
      source: 'request_retry',
      timestamp: '2026-01-01T10:00:01.000Z',
      uuid: 'r1',
      parentUuid: 'u1',
      ...fields,
    });

  it('reads a retry record and binds it by its inherited prompt id', () => {
    const { items } = parseClaudeJsonl([prompted('u1', 'p1', '2026-01-01T10:00:00.000Z', 'Hello'), retry()].join('\n'));
    expect(items[1].providerTurnId).toBe('p1');
    expect(items[1].semantic).toMatchObject({
      type: 'model_retry',
      status: 429,
      message: '429 synthetic rate limit',
      attempt: 1,
      maxRetries: 10,
      retryInMs: 609,
    });
  });

  it('caps the retry message and keeps other system records generic', () => {
    const { items } = parseClaudeJsonl(
      [
        retry({ error: { message: 'x'.repeat(2000) } }),
        line({ type: 'system', subtype: 'other_notice', timestamp: '2026-01-01T10:00:02.000Z', uuid: 's2' }),
        retry({ error: 'not an object', uuid: 'r3' }),
      ].join('\n'),
    );
    expect(items[0].semantic).toMatchObject({ type: 'model_retry', status: null });
    expect((items[0].semantic as { message: string }).message).toHaveLength(500);
    expect(items[1].semantic).toMatchObject({ type: 'unknown', recordType: 'system.other_notice' });
    expect(items[2].semantic).toMatchObject({ type: 'unknown', recordType: 'system.api_error' });
  });

  it('offers composed assistant and user record types to adapters too', () => {
    installSessionRecordAdapters([
      {
        extensionId: 'probe',
        adapter: {
          provider: 'claude',
          recordTypes: ['assistant.api_error'],
          adapt: () => ({
            type: 'model_retry',
            status: null,
            message: 'x',
            attempt: null,
            maxRetries: null,
            retryInMs: null,
            data: {},
          }),
        },
      },
    ]);
    const { items } = parseClaudeJsonl(
      line({
        type: 'assistant',
        uuid: 'a9',
        parentUuid: 'u1',
        isApiErrorMessage: true,
        timestamp: '2026-01-01T10:00:02.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'synthetic error' }] },
      }),
    );
    expect(items[0].semantic?.type).toBe('model_retry');
  });
});
