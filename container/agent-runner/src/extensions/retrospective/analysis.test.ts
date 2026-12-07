import { describe, expect, it } from 'bun:test';

import type {
  AgentProvider,
  AgentQuery,
  ProviderEvent,
  ProviderUsage,
  QueryInput,
} from '../../shared/providers/types.js';
import {
  InvalidRetrospectiveResultError,
  RETROSPECTIVE_OUTPUT_SCHEMA,
  RetrospectiveProviderError,
  parseRetrospectiveResult,
  renderRetrospectivePrompt,
  runRetrospectiveAnalysis,
} from './analysis.js';

class ScriptedProvider implements AgentProvider {
  readonly supportsNativeSlashCommands = false;
  seenInput: QueryInput | null = null;

  constructor(private readonly script: ProviderEvent[]) {}

  query(input: QueryInput): AgentQuery {
    this.seenInput = input;
    const script = this.script;
    async function* events(): AsyncGenerator<ProviderEvent> {
      yield* script;
    }
    return { push() {}, end() {}, abort() {}, events: events() };
  }

  isSessionInvalid(): boolean {
    return false;
  }
}

const suggestion = {
  category: 'preference',
  body: '默认用简体中文回答',
  scope: '本组所有对话',
  evidence: [{ messageSeq: 4, quote: '以后都用简体回答' }],
  supersedes: null,
  skill: null,
};

const input = {
  conversation: [{ seq: 4, role: 'user' as const, timestamp: '2026-10-01T10:00:00Z', text: '以后都用简体回答' }],
  existing: [{ id: 'sug-1', category: 'fact', body: '用户叫示例巳', status: 'active' }],
};

describe('parseRetrospectiveResult', () => {
  it('accepts a fenced result and keeps quotes byte for byte', () => {
    const quoted = { ...suggestion, evidence: [{ messageSeq: 4, quote: ' 以后都用简体回答' }] };
    const text =
      'analysis first\n```retrospective_result\n' +
      JSON.stringify({ verdict: 'suggest', reason: '用户明确说了偏好', diagnosis: [], suggestions: [quoted] }) +
      '\n```';
    const result = parseRetrospectiveResult(text);
    expect(result.verdict).toBe('suggest');
    expect(result.suggestions[0].evidence[0].quote).toBe(' 以后都用简体回答');
    expect(result.suggestions[0].supersedes).toBeNull();
  });

  it('accepts bare JSON returned under outputSchema', () => {
    const result = parseRetrospectiveResult(
      JSON.stringify({
        verdict: 'no_change',
        reason: '只是一次性纠正',
        diagnosis: [{ kind: 'tool', summary: '图片接口超时' }],
        suggestions: [],
      }),
    );
    expect(result).toEqual({
      verdict: 'no_change',
      reason: '只是一次性纠正',
      diagnosis: [{ kind: 'tool', summary: '图片接口超时' }],
      suggestions: [],
    });
  });

  it('treats omitted nullable keys as null', () => {
    const { supersedes: _s, skill: _k, ...withoutNullables } = suggestion;
    const result = parseRetrospectiveResult(
      JSON.stringify({ verdict: 'suggest', reason: 'r', diagnosis: [], suggestions: [withoutNullables] }),
    );
    expect(result.suggestions[0].skill).toBeNull();
    expect(result.suggestions[0].supersedes).toBeNull();
  });

  it.each([
    ['unknown top-level key', { verdict: 'no_change', reason: 'r', diagnosis: [], suggestions: [], extra: 1 }],
    ['suggest without suggestions', { verdict: 'suggest', reason: 'r', diagnosis: [], suggestions: [] }],
    ['no_change with suggestions', { verdict: 'no_change', reason: 'r', diagnosis: [], suggestions: [suggestion] }],
    ['empty reason', { verdict: 'no_change', reason: ' ', diagnosis: [], suggestions: [] }],
    ['retired verdict', { verdict: 'change', reason: 'r', diagnosis: [], suggestions: [] }],
    [
      'unknown category',
      { verdict: 'suggest', reason: 'r', diagnosis: [], suggestions: [{ ...suggestion, category: 'rule' }] },
    ],
    [
      'non-integer seq',
      {
        verdict: 'suggest',
        reason: 'r',
        diagnosis: [],
        suggestions: [{ ...suggestion, evidence: [{ messageSeq: '4', quote: 'x' }] }],
      },
    ],
    [
      'unknown diagnosis kind',
      { verdict: 'no_change', reason: 'r', diagnosis: [{ kind: 'mood', summary: 's' }], suggestions: [] },
    ],
  ])('rejects %s', (_label, value) => {
    expect(() => parseRetrospectiveResult(JSON.stringify(value))).toThrow(InvalidRetrospectiveResultError);
  });

  it('falls back to one json-labelled fence when the named fence is absent', () => {
    const text =
      'Here is the result:\n```json\n' +
      JSON.stringify({ verdict: 'no_change', reason: '只是一次性纠正', diagnosis: [], suggestions: [] }) +
      '\n```';
    expect(parseRetrospectiveResult(text).verdict).toBe('no_change');
  });

  it('prefers the named fence over a json fence and refuses two json fences', () => {
    const named = JSON.stringify({ verdict: 'no_change', reason: 'named', diagnosis: [], suggestions: [] });
    const other = JSON.stringify({ verdict: 'no_change', reason: 'json', diagnosis: [], suggestions: [] });
    expect(
      parseRetrospectiveResult('```json\n' + other + '\n```\n```retrospective_result\n' + named + '\n```').reason,
    ).toBe('named');
    expect(() => parseRetrospectiveResult('```json\n' + other + '\n```\n```json\n' + other + '\n```')).toThrow(
      'expected exactly one',
    );
  });

  it('rejects prose without a result block', () => {
    expect(() => parseRetrospectiveResult('nothing to learn here')).toThrow('expected exactly one');
  });
});

describe('RETROSPECTIVE_OUTPUT_SCHEMA', () => {
  it('requires every key of every object, as strict decoding needs', () => {
    const visit = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const obj = node as Record<string, unknown>;
      if (obj.type === 'object') {
        expect(obj.additionalProperties).toBe(false);
        expect([...(obj.required as string[])].sort()).toEqual(Object.keys(obj.properties as object).sort());
      }
      Object.values(obj).forEach(visit);
    };
    visit(RETROSPECTIVE_OUTPUT_SCHEMA);
  });
});

describe('renderRetrospectivePrompt', () => {
  it('lists every message with its seq and the existing entries, and adds focus only when given', () => {
    const prompt = renderRetrospectivePrompt(input);
    expect(prompt).toContain('"seq":4');
    expect(prompt).toContain('"id":"sug-1"');
    expect(prompt).toContain('Never propose situational corrections');
    expect(prompt).not.toContain('focus on');
    expect(renderRetrospectivePrompt({ ...input, focus: '语气' })).toContain('focus on: 语气');
  });
});

describe('runRetrospectiveAnalysis', () => {
  const usage: ProviderUsage = {
    provider: 'codex',
    tokensIn: 100,
    tokensOut: 20,
    costUsd: 0.01,
    costEstimated: true,
    breakdown: [],
    modelId: 'gpt-test',
  };

  it('runs the provider in the review profile with the schema and returns the parsed result', async () => {
    const provider = new ScriptedProvider([
      { type: 'error', message: 'Reconnecting... 1/5', retryInFlight: true },
      {
        type: 'result',
        text: JSON.stringify({ verdict: 'suggest', reason: 'r', diagnosis: [], suggestions: [suggestion] }),
        usage,
      },
    ]);
    const out = await runRetrospectiveAnalysis({
      provider,
      cwd: '/tmp',
      input,
      abortSignal: new AbortController().signal,
    });
    expect(provider.seenInput?.executionProfile).toBe('review');
    expect(provider.seenInput?.outputSchema).toBe(RETROSPECTIVE_OUTPUT_SCHEMA);
    expect(out.result.suggestions).toHaveLength(1);
    expect(out.usage).toEqual(usage);
  });

  it('keeps the usage of an invalid answer', async () => {
    const provider = new ScriptedProvider([{ type: 'result', text: '{"verdict":"maybe"}', usage }]);
    const err = await runRetrospectiveAnalysis({
      provider,
      cwd: '/tmp',
      input,
      abortSignal: new AbortController().signal,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvalidRetrospectiveResultError);
    expect((err as InvalidRetrospectiveResultError).usage).toEqual(usage);
  });

  it('surfaces a provider error with its classification', async () => {
    const provider = new ScriptedProvider([{ type: 'error', message: 'quota', classification: 'quota' }]);
    const err = await runRetrospectiveAnalysis({
      provider,
      cwd: '/tmp',
      input,
      abortSignal: new AbortController().signal,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RetrospectiveProviderError);
    expect((err as RetrospectiveProviderError).classification).toBe('quota');
  });
});
