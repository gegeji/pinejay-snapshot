import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb } from '../../shared/db/connection.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { insertUsageTurn } from '../../shared/db/usage-turns.js';
import * as queryIssues from '../../core/runtime-board/query-issues.js';
import { createPanelReaders } from './readers.js';

beforeEach(() => {
  initMigratedTestDb();
});

afterEach(() => {
  closeDb();
});

function toolFailure(agentGroupId: string, sessionId: string, minutesAgo: number): void {
  recordRuntimeEvent({
    severity: 'critical',
    summary: 'Synthetic tool failure',
    agentGroupId,
    sessionId,
    occurredAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    detail: {
      kind: 'agent.mcp-tool-error',
      tool: 'synthetic_tool',
      argsRedacted: {},
      exceptionMessage: 'synthetic failure',
      stackTop: 'synthetic.ts:1',
      durationMs: 1,
    },
  });
}

function usage(id: string, agentGroupId: string, tokensIn: number): void {
  insertUsageTurn({
    usage_uuid: id,
    created_at: new Date().toISOString(),
    agent_group_id: agentGroupId,
    session_id: `${agentGroupId}-session`,
    turn_id: null,
    kind: 'chat',
    channel: 'telegram',
    provider: 'claude',
    model_id: 'claude-test',
    tokens_in: tokensIn,
    tokens_out: 1,
    cache_read_tokens: null,
    cache_write_tokens: null,
    cost_usd: 0.01,
    cost_estimated: 0,
    usage_json: null,
  });
}

describe('panel readers limited to one group', () => {
  it('project a problem from that group’s events only', () => {
    toolFailure('group-a', 'sess-a', 2);
    toolFailure('group-b', 'sess-b', 1);
    toolFailure('group-b', 'sess-b', 3);
    const readers = createPanelReaders();

    const everyone = readers.listProblems({ limit: 20 }).problems;
    expect(everyone).toHaveLength(1);
    expect([...everyone[0].affectedAgentGroupIds].sort()).toEqual(['group-a', 'group-b']);

    const own = readers.listProblems({ agentGroupId: 'group-a', limit: 20 }).problems;
    expect(own).toHaveLength(1);
    expect(own[0].affectedAgentGroupIds).toEqual(['group-a']);
    expect(own[0].affectedSessionIds).toEqual(['sess-a']);
    expect(own[0].occurrenceCount).toBe(1);

    const detail = readers.getProblem(own[0].issueKey, 'group-a');
    expect(detail?.occurrences.map((event) => event.agentGroupId)).toEqual(['group-a']);
    expect(readers.getProblem(own[0].issueKey, 'group-c')).toBeNull();
  });

  it('return every occurrence of the group in a problem detail, not the three the list keeps', () => {
    for (let minutes = 1; minutes <= 6; minutes += 1) toolFailure('group-a', 'sess-a', minutes);
    toolFailure('group-b', 'sess-b', 0);
    const readers = createPanelReaders();
    const [own] = readers.listProblems({ agentGroupId: 'group-a', limit: 20 }).problems;

    const detail = readers.getProblem(own!.issueKey, 'group-a');

    expect(detail?.occurrences).toHaveLength(6);
    expect(new Set(detail?.occurrences.map((event) => event.agentGroupId))).toEqual(new Set(['group-a']));
    expect(detail?.occurrenceCount).toBe(6);
  });

  it('keeps the occurrences the group projection already has when the global detail scan misses them', () => {
    for (let minutes = 1; minutes <= 2; minutes += 1) toolFailure('group-a', 'sess-a', minutes);
    toolFailure('group-b', 'sess-b', 0);
    const readers = createPanelReaders();
    const [own] = readers.listProblems({ agentGroupId: 'group-a', limit: 20 }).problems;
    const detail = vi.spyOn(queryIssues, 'queryRuntimeBoardIssue').mockReturnValue({
      ...own!,
      occurrences: own!.occurrences.filter(() => false),
    } as unknown as ReturnType<typeof queryIssues.queryRuntimeBoardIssue>);
    try {
      const shown = readers.getProblem(own!.issueKey, 'group-a');
      expect(shown?.occurrences.map((event) => event.id).sort()).toEqual(
        own!.occurrences.map((event) => event.id).sort(),
      );
      expect(shown?.occurrences).toHaveLength(2);
    } finally {
      detail.mockRestore();
    }
  });

  it('sum usage of that group only', () => {
    usage('u1', 'group-a', 10);
    usage('u2', 'group-b', 100);
    const readers = createPanelReaders();
    expect(readers.usageSummary('group-a').today.tokensIn).toBe(10);
    expect(readers.usageSummary().today.tokensIn).toBe(110);
    const today = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
    for (const groupBy of ['agent_group', 'model'] as const) {
      const rows = readers.usageSeries({
        granularity: 'day',
        from: today,
        to: today,
        groupBy,
        agentGroupId: 'group-a',
      });
      expect(rows.reduce((sum, row) => sum + row.tokensIn, 0)).toBe(10);
    }
  });
});
