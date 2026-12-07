import { describe, expect, it } from 'vitest';

import type { TranscriptItemView, TurnUsageRecordView } from '../../hooks/useSessionDetail';
import { changedConditions, modelRequestSummary, ruleSections, runConditions, usageSplit } from './turnRecords';

function context(effort: string, extra: Record<string, unknown> = {}): TranscriptItemView {
  return {
    kind: 'other',
    timestamp: '2026-10-01T08:00:01Z',
    semantic: {
      type: 'turn_context',
      turnId: 't',
      cwd: '/workspace/agent',
      workspaceRoots: ['/workspace/agent'],
      currentDate: '2026-10-01',
      timezone: 'Etc/UTC',
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'workspace-write', network_access: false },
      permissionProfile: null,
      model: 'synthetic-model',
      reasoningEffort: effort,
      collaborationMode: 'default',
      realtimeActive: false,
      summaryMode: 'auto',
      data: extra,
    },
  };
}

const tokenUsage: TranscriptItemView = {
  kind: 'other',
  timestamp: '2026-10-01T08:00:30Z',
  semantic: {
    type: 'token_usage',
    lastUsage: { input_tokens: 68_000, cached_input_tokens: 60_000 },
    totalUsage: { input_tokens: 1 },
    modelContextWindow: 272_000,
    rateLimits: {
      primary: { used_percent: 38, window_minutes: 300, resets_at: 1_790_000_000 },
      secondary: { used_percent: 19, window_minutes: 10_080 },
    },
    data: {},
  },
};

function prompt(developer: string): TranscriptItemView {
  return {
    kind: 'other',
    timestamp: '2026-10-01T08:00:00Z',
    semantic: {
      type: 'prompt_context',
      role: 'developer',
      sections: [
        { kind: 'permissions', title: '运行权限', text: 'Workspace write.' },
        { kind: 'developer', title: '开发者指令', text: developer },
      ],
    },
  };
}

function usage(row: Partial<TurnUsageRecordView>): TurnUsageRecordView {
  return {
    usageUuid: 'u1',
    createdAt: '2026-10-01T08:04:00Z',
    provider: 'codex',
    modelId: 'synthetic-model',
    tokensIn: null,
    tokensOut: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    newInputTokens: null,
    reasoningTokens: null,
    costUsd: null,
    costEstimated: false,
    ...row,
  };
}

describe('run conditions', () => {
  it('reads the listed fields, the context share of the last request and the quota windows', () => {
    const conditions = runConditions([context('high'), tokenUsage])!;
    expect(conditions).toMatchObject({
      model: 'synthetic-model',
      reasoningEffort: 'high',
      sandboxType: 'workspace-write',
      networkAccess: false,
      contextWindow: 272_000,
    });
    expect(conditions.contextShare).toBeCloseTo(0.25);
    expect(conditions.quota).toEqual([
      { windowMinutes: 300, usedPercent: 38, resetsAt: new Date(1_790_000_000_000).toISOString() },
      { windowMinutes: 10_080, usedPercent: 19, resetsAt: null },
    ]);
    expect(Object.keys(conditions)).not.toEqual(expect.arrayContaining(['workspaceRoots', 'summaryMode']));
  });

  it('reports a changed value together with the previous one, ignoring fields either turn did not record', () => {
    const previous = runConditions([context('medium')])!;
    const current = runConditions([context('high'), tokenUsage])!;
    expect([...changedConditions(current, previous)]).toEqual([['reasoningEffort', 'medium']]);
    expect(runConditions([])).toBeNull();
  });
});

describe('run rules', () => {
  it('lists the sections of each prompt record in order, numbering repeated kinds', () => {
    const rules = ruleSections([prompt('Read first.'), prompt('Then write.')])!;
    expect(rules.map((rule) => rule.key)).toEqual(['permissions#0', 'developer#0', 'permissions#1', 'developer#1']);
    expect(ruleSections([context('high')])).toBeNull();
  });
});

function shape(hash: string, systemText: string, toolNames: string[]): TranscriptItemView {
  return {
    kind: 'other',
    timestamp: '2026-10-01T08:00:01Z',
    source: 'claude',
    semantic: {
      type: 'model_request_shape',
      shapeHash: hash,
      systemText,
      systemBytes: systemText.length,
      toolNames,
      data: {},
    },
  };
}

function request(at: string, shapeHash: string, messageCount: number, keep: number | null): TranscriptItemView {
  return {
    kind: 'other',
    timestamp: at,
    source: 'claude',
    semantic: {
      type: 'model_request',
      requestId: 'req-1',
      model: 'synthetic-model',
      shapeHash,
      messageHashes: [],
      messageCount,
      keep,
      data: {},
    },
  };
}

function retry(at: string): TranscriptItemView {
  return {
    kind: 'other',
    timestamp: at,
    semantic: { type: 'model_retry', status: 429, message: null, attempt: 1, maxRetries: 10, retryInMs: 600, data: {} },
  };
}

describe('model request summary', () => {
  it('merges shapes and requests, counts new messages and marks a request that followed a retry', () => {
    const summary = modelRequestSummary([
      shape('s1', 'You are a synthetic agent.', ['Read', 'Bash']),
      request('2026-10-01T08:00:02Z', 's1', 1, 0),
      request('2026-10-01T08:00:05Z', 's1', 3, 1),
      retry('2026-10-01T08:00:07Z'),
      request('2026-10-01T08:00:08Z', 's1', 5, 3),
    ])!;
    expect(summary.source).toBe('claude');
    expect(summary.requestCount).toBe(3);
    expect(summary.toolNames).toEqual(['Read', 'Bash']);
    expect(summary.systemDiffersAt).toBeNull();
    expect(summary.requests.map((line) => [line.messageCount, line.added, line.retried])).toEqual([
      [1, 1, false],
      [3, 2, false],
      [5, 2, true],
    ]);
  });

  it('reports the first request whose system prompt differs from the first one', () => {
    const summary = modelRequestSummary([
      shape('s1', 'First prompt', []),
      shape('s2', 'Changed prompt', []),
      request('2026-10-01T08:00:02Z', 's1', 1, null),
      request('2026-10-01T08:00:03Z', 's1', 2, null),
      request('2026-10-01T08:00:04Z', 's2', 3, null),
    ])!;
    expect(summary.systemDiffersAt).toBe(3);
    expect(summary.requests[0].added).toBeNull();
  });

  it('is null for a turn without model request records', () => {
    expect(modelRequestSummary([context('high'), tokenUsage])).toBeNull();
  });
});

describe('usage split', () => {
  it('keeps the Host new input for a Claude row whose total includes both caches', () => {
    const split = usageSplit([
      usage({
        provider: 'claude',
        tokensIn: 55_000,
        cacheReadTokens: 50_000,
        cacheWriteTokens: 4_000,
        newInputTokens: 1_000,
        tokensOut: 900,
        costUsd: 0.12,
      }),
    ])!;
    expect(split).toMatchObject({ newInput: 1_000, cacheRead: 50_000, cacheWrite: 4_000, output: 900, total: 55_900 });
    expect(split.costEstimated).toBe(false);
  });

  it('sums Codex rows, keeps reasoning and marks an estimated amount', () => {
    const split = usageSplit([
      usage({
        usageUuid: 'a',
        tokensIn: 87_019,
        cacheReadTokens: 85_760,
        newInputTokens: 1_259,
        tokensOut: 490,
        reasoningTokens: 255,
        costUsd: 0.02,
        costEstimated: true,
      }),
      usage({
        usageUuid: 'b',
        tokensIn: 1_000,
        cacheReadTokens: 0,
        newInputTokens: 1_000,
        tokensOut: 10,
        costUsd: 0.01,
      }),
    ])!;
    expect(split).toMatchObject({ newInput: 2_259, cacheRead: 85_760, cacheWrite: null, reasoning: 255 });
    expect(split.costUsd).toBeCloseTo(0.03);
    expect(split.costEstimated).toBe(true);
    expect(usageSplit([])).toBeNull();
  });
});
