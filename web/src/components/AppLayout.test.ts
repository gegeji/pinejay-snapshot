import { describe, expect, it } from 'vitest';

import { agentCount, deriveAppHostStatus } from './AppLayout';

describe('deriveAppHostStatus', () => {
  it('fails closed when the snapshot is missing, stale, or carries a read error', () => {
    const base = { hasSnapshot: true, hasReadError: false, attentionCount: 0, runningCount: 2, ageSeconds: 3 };
    expect(deriveAppHostStatus({ ...base, hasSnapshot: false }).state).toBe('unknown');
    expect(deriveAppHostStatus({ ...base, hasReadError: true }).state).toBe('unknown');
    expect(deriveAppHostStatus({ ...base, usageReadError: 'usage ledger unavailable' }).state).toBe('unknown');
    expect(deriveAppHostStatus({ ...base, ageSeconds: 16 }).state).toBe('unknown');
  });

  it('only reports healthy from a fresh readable snapshot without attention sessions', () => {
    expect(
      deriveAppHostStatus({
        hasSnapshot: true,
        hasReadError: false,
        attentionCount: 0,
        runningCount: 2,
        ageSeconds: 3,
      }),
    ).toEqual({ state: 'healthy', label: { key: 'shell.host.healthy', params: { n: 2 } } });
    expect(
      deriveAppHostStatus({
        hasSnapshot: true,
        hasReadError: false,
        attentionCount: 1,
        runningCount: 2,
        ageSeconds: 3,
      }).state,
    ).toBe('degraded');
  });
});

describe('agentCount', () => {
  it('counts agents, not sessions, in the given health states', () => {
    const sessions = [
      { agentGroupId: 'a', healthStatus: 'running' },
      { agentGroupId: 'a', healthStatus: 'running' },
      { agentGroupId: 'b', healthStatus: 'running' },
      { agentGroupId: 'c', healthStatus: 'error' },
      { agentGroupId: 'd', healthStatus: 'idle' },
    ];
    expect(agentCount(sessions, ['running'])).toBe(2);
    expect(agentCount(sessions, ['stuck', 'error'])).toBe(1);
    expect(agentCount(undefined, ['running'])).toBe(0);
  });
});
