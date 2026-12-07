import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { translateClaudeSdkMessage } from './claude.js';
import { ClaudeUsageBaselineTracker, readCostStateBaseline } from './claude-usage-baseline.js';
import type { ClaudeCumulativeBaseline, ProviderUsage } from './types.js';

const SESSION = '5f0c1d2e-0000-4000-8000-000000000001';
const OPUS = 'claude-opus-4-8';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function transcript(lines: unknown[], raw: string[] = []): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-baseline-'));
  dirs.push(dir);
  const file = path.join(dir, `${SESSION}.jsonl`);
  fs.writeFileSync(file, [...lines.map((l) => JSON.stringify(l)), ...raw].join('\n') + '\n');
  return file;
}

interface Usage {
  input_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  output_tokens: number;
}

function assistant(messageId: string, requestId: string, usage: Usage, blocks = 2): unknown[] {
  return Array.from({ length: blocks }, (_, i) => ({
    type: 'assistant',
    sessionId: SESSION,
    requestId,
    uuid: `${messageId}-${i}`,
    message: { id: messageId, model: OPUS, role: 'assistant', content: [{ type: 'text', text: `part ${i}` }], usage },
  }));
}

function costState(cost: number, m: { input: number; cacheRead: number; cacheWrite: number; output: number }) {
  return {
    type: 'cost-state',
    sessionId: SESSION,
    totalCostUSD: cost,
    totalAPIDuration: 1000,
    totalAPIDurationWithoutRetries: 1000,
    totalToolDuration: 0,
    totalLinesAdded: 0,
    totalLinesRemoved: 0,
    totalDuration: 2000,
    startTime: 1_792_000_000_000,
    modelUsage: {
      [OPUS]: {
        inputTokens: m.input,
        outputTokens: m.output,
        cacheReadInputTokens: m.cacheRead,
        cacheCreationInputTokens: m.cacheWrite,
        webSearchRequests: 0,
        costUSD: cost,
      },
    },
  };
}

function dedupedUsage(file: string): { input: number; cacheRead: number; cacheWrite: number; output: number } {
  const seen = new Set<string>();
  const sum = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  for (const line of fs.readFileSync(file, 'utf-8').split('\n')) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    if (entry.type !== 'assistant' || seen.has(entry.message.id)) continue;
    seen.add(entry.message.id);
    const u = entry.message.usage as Usage;
    sum.input += u.input_tokens;
    sum.cacheRead += u.cache_read_input_tokens;
    sum.cacheWrite += u.cache_creation_input_tokens;
    sum.output += u.output_tokens;
  }
  return sum;
}

function result(models: Record<string, [number, number, number, number, number]>, extra: Record<string, unknown> = {}) {
  const modelUsage = Object.fromEntries(
    Object.entries(models).map(([id, m]) => [
      id,
      {
        inputTokens: m[0],
        cacheReadInputTokens: m[1],
        cacheCreationInputTokens: m[2],
        outputTokens: m[3],
        costUSD: m[4],
      },
    ]),
  );
  const cost = Object.values(models).reduce((a, m) => a + m[4], 0);
  const usage = (
    translateClaudeSdkMessage({
      type: 'result',
      subtype: 'success',
      result: 'ok',
      session_id: SESSION,
      usage: { input_tokens: 1, output_tokens: 1 },
      total_cost_usd: cost,
      modelUsage,
      ...extra,
    }).find((e) => e.type === 'result') as { usage: ProviderUsage }
  ).usage;
  return usage;
}

function delta(usage: ProviderUsage) {
  const b = usage.cumulativeBaseline as ClaudeCumulativeBaseline;
  const now = (usage.rawUsage?.modelUsage as Record<string, Record<string, number>>)[OPUS];
  const before = b.models[OPUS];
  return {
    input: now.inputTokens - (before?.inputTokens ?? 0),
    cacheRead: now.cacheReadInputTokens - (before?.cacheReadInputTokens ?? 0),
    cacheWrite: now.cacheCreationInputTokens - (before?.cacheCreationInputTokens ?? 0),
    output: now.outputTokens - (before?.outputTokens ?? 0),
    cost: (usage.costUsd ?? 0) - (b.costUsd ?? 0),
  };
}

const turn1 = {
  input_tokens: 3,
  cache_read_input_tokens: 18_000,
  cache_creation_input_tokens: 12_000,
  output_tokens: 4,
};
const turn2 = {
  input_tokens: 10,
  cache_read_input_tokens: 18_100,
  cache_creation_input_tokens: 12_751,
  output_tokens: 6,
};

describe('Claude Code that writes cost-state (2.1.284+)', () => {
  test('a resumed query continues from the last cost-state, and the reported baseline yields only the new turn', () => {
    const file = transcript([
      { type: 'user', sessionId: SESSION, message: { role: 'user', content: 'one' } },
      ...assistant('msg_1', 'req_1', turn1),
      costState(0.09, { input: 3, cacheRead: 18_000, cacheWrite: 12_000, output: 4 }),
    ]);
    const baseline = readCostStateBaseline(file, SESSION);
    expect(baseline).toMatchObject({ source: 'cost-state', costUsd: 0.09 });

    fs.appendFileSync(
      file,
      assistant('msg_2', 'req_2', turn2, 3)
        .map((l) => JSON.stringify(l))
        .join('\n') + '\n',
    );
    const tracker = new ClaudeUsageBaselineTracker(baseline);
    const usage = tracker.attach(result({ [OPUS]: [13, 36_100, 24_751, 10, 0.107367] }));
    const d = delta(usage);
    expect(d).toMatchObject({ input: 10, cacheRead: 18_100, cacheWrite: 12_751, output: 6 });
    expect(d.cost).toBeCloseTo(0.017367, 9);
    const transcriptTotal = dedupedUsage(file);
    expect(transcriptTotal).toEqual({ input: 13, cacheRead: 36_100, cacheWrite: 24_751, output: 10 });
    expect(30_003 + (d.input + d.cacheRead + d.cacheWrite)).toBe(
      transcriptTotal.input + transcriptTotal.cacheRead + transcriptTotal.cacheWrite,
    );
  });

  test('the last valid entry for the session wins; other sessions, invalid entries and NUL padding are handled', () => {
    const other = { ...costState(9, { input: 1, cacheRead: 1, cacheWrite: 1, output: 1 }), sessionId: 'other' };
    const invalid = { ...costState(-1, { input: 1, cacheRead: 1, cacheWrite: 1, output: 1 }) };
    const file = transcript(
      [
        costState(0.1, { input: 1, cacheRead: 10, cacheWrite: 5, output: 2 }),
        costState(0.2, { input: 2, cacheRead: 20, cacheWrite: 5, output: 3 }),
        other,
        invalid,
      ],
      ['{"type":"cost-state", truncated'],
    );
    expect(readCostStateBaseline(file, SESSION)?.costUsd).toBe(0.2);
    const padded = transcript(
      [],
      ['\u0000\u0000' + JSON.stringify(costState(0.3, { input: 3, cacheRead: 30, cacheWrite: 5, output: 4 }))],
    );
    expect(readCostStateBaseline(padded, SESSION)?.costUsd).toBe(0.3);
  });

  test('a process killed before writing leaves the earlier cost-state as the baseline', () => {
    const file = transcript([
      ...assistant('msg_1', 'req_1', turn1),
      costState(0.09, { input: 3, cacheRead: 18_000, cacheWrite: 12_000, output: 4 }),
      ...assistant('msg_2', 'req_2', turn2),
    ]);
    expect(readCostStateBaseline(file, SESSION)?.costUsd).toBe(0.09);
  });
});

describe('Claude Code without cost-state (2.1.270 and earlier)', () => {
  test('a resumed query starts from zero: no baseline, the result is the turn', () => {
    const file = transcript([...assistant('msg_1', 'req_1', turn1), ...assistant('msg_2', 'req_2', turn2, 3)]);
    expect(readCostStateBaseline(file, SESSION)).toBeNull();
    const tracker = new ClaudeUsageBaselineTracker(readCostStateBaseline(file, SESSION));
    const usage = tracker.attach(result({ [OPUS]: [10, 18_100, 12_751, 6, 0.017367] }));
    expect(usage.cumulativeBaseline).toEqual({ source: 'none', costUsd: null, models: {}, tokensSinceSplit: null });
    expect(usage.tokensIn).toBe(30_861);
  });

  test('a missing or unreadable transcript (new session) has no baseline', () => {
    expect(readCostStateBaseline(null, SESSION)).toBeNull();
    expect(readCostStateBaseline('/nonexistent/x.jsonl', SESSION)).toBeNull();
  });
});

describe('baseline within one query', () => {
  test('each later result continues from the previous one', () => {
    const tracker = new ClaudeUsageBaselineTracker(null);
    const first = tracker.attach(result({ [OPUS]: [10, 1000, 100, 10, 0.3] }));
    const second = tracker.attach(result({ [OPUS]: [20, 2000, 200, 20, 0.6] }));
    expect(first.cumulativeBaseline?.source).toBe('none');
    expect(second.cumulativeBaseline).toMatchObject({ source: 'previous-result', costUsd: 0.3 });
    expect(delta(second)).toMatchObject({ input: 10, cacheRead: 1000, cacheWrite: 100, output: 10 });
  });

  test('a crash result with zeroed totals is no baseline', () => {
    const tracker = new ClaudeUsageBaselineTracker(null);
    tracker.attach(result({ [OPUS]: [10, 1000, 100, 10, 0.3] }));
    tracker.attach(result({ [OPUS]: [0, 0, 0, 0, 0] }));
    const next = tracker.attach(result({ [OPUS]: [20, 2000, 200, 20, 0.6] }));
    expect(next.cumulativeBaseline?.costUsd).toBe(0.3);
  });

  test('a split-less result keeps the split baseline and carries its per-turn tokens', () => {
    const tracker = new ClaudeUsageBaselineTracker(null);
    tracker.attach(result({ [OPUS]: [10, 1000, 100, 10, 0.3] }));
    const splitless = translateClaudeSdkMessage({
      type: 'result',
      subtype: 'error_during_execution',
      session_id: SESSION,
      usage: { input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 3 },
      total_cost_usd: 0.35,
      errors: ['x'],
    }).find((e) => e.type === 'result') as { usage: ProviderUsage };
    tracker.attach(splitless.usage);
    const next = tracker.attach(result({ [OPUS]: [20, 2000, 200, 20, 0.6] }));
    expect(next.cumulativeBaseline).toMatchObject({
      source: 'previous-result',
      costUsd: 0.35,
      tokensSinceSplit: { input: 5, cacheRead: 100, cacheWrite: 0, output: 3 },
    });
    expect(next.cumulativeBaseline?.models[OPUS].costUSD).toBe(0.3);
  });

  test('non-cumulative usage passes through untouched', () => {
    const tracker = new ClaudeUsageBaselineTracker(null);
    const usage: ProviderUsage = {
      provider: 'codex',
      tokensIn: 1,
      tokensOut: 1,
      costUsd: null,
      costEstimated: true,
      breakdown: [],
    };
    expect(tracker.attach(usage)).toBe(usage);
  });
});

test('costBasis stays in the reported model split', () => {
  const usage = translateClaudeSdkMessage({
    type: 'result',
    result: 'ok',
    session_id: SESSION,
    usage: { input_tokens: 1, output_tokens: 1 },
    total_cost_usd: 0.004,
    modelUsage: { 'gpt-6.1-sol': { inputTokens: 100, outputTokens: 20, costUSD: 0.004, costBasis: 'unknown' } },
  }).find((e) => e.type === 'result') as { usage: ProviderUsage };
  expect((usage.usage.rawUsage?.modelUsage as Record<string, { costBasis?: string }>)['gpt-6.1-sol'].costBasis).toBe(
    'unknown',
  );
});

describe('ClaudeProvider.query baseline wiring', () => {
  const src = fs.readFileSync(new URL('./claude.ts', import.meta.url), 'utf8');
  const query = src.slice(src.indexOf('  query(input: QueryInput): AgentQuery {'));

  test('reads the resumed session cost-state before the SDK spawns Claude Code', () => {
    const read = query.indexOf('readCostStateBaseline(findTranscriptPath(input.continuation), input.continuation)');
    expect(read).toBeGreaterThan(0);
    expect(read).toBeLessThan(query.indexOf('sdkQuery({'));
  });

  test('attaches the baseline to every result usage the query yields', () => {
    expect(query).toMatch(
      /event\.type === 'result' && event\.usage \? \{ \.\.\.event, usage: usageBaseline\.attach\(event\.usage\) \}/,
    );
  });
});
