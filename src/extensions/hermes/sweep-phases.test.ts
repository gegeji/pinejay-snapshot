import { describe, expect, it, vi } from 'vitest';

vi.mock('./review-ledger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./review-ledger.js')>()),
  listRecentReviewItems: vi.fn(() => []),
}));

vi.mock('./prewake.js', () => ({
  prepareHermesDueTasks: vi.fn(() => ({ prepared: 0, failed: 0, skipped: 0 })),
  settleHermesRuns: vi.fn(() => 0),
  pruneHermesTrail: vi.fn(),
}));

import { hostInstall } from '../../shared/extension-host/host-install.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { hermesHost } from './host-context.js';
import { prepareHermesDueTasks } from './prewake.js';
import { hermesSweepPhaseContribution } from './sweep-phases.js';

hermesHost.set({ install: { ...hostInstall, dataDir: '/state-root-for-test' }, settings: hostExtensionSettings });

describe('hermes-prewake evidence paths', () => {
  it('reads the Feed database the Feed module writes, not a cwd-relative copy', () => {
    const phase = hermesSweepPhaseContribution.phases.find((p) => p.id === 'hermes-prewake');
    if (!phase || phase.mode !== 'inline') throw new Error('hermes-prewake must be an inline phase');
    phase.run({
      session: { id: 's1', agent_group_id: 'hermes_agent' },
      agentGroup: { id: 'hermes_agent', folder: 'hermes_agent' },
      inDb: {},
      sweepIntervalMs: 60_000,
    } as never);
    const input = vi.mocked(prepareHermesDueTasks).mock.calls[0][1];
    expect(input.feedDbPath).toBe('/state-root-for-test/feed.db');
    expect(input.sessionId).toBe('s1');
    expect(input.trail).toBeDefined();
    expect(input).not.toHaveProperty('talkDir');
    expect(input.chronicleDbPath).toBe('/state-root-for-test/chronicle/chronicle.db');
    expect(input.sessionDigestDir).toBe('/state-root-for-test/hermes');
  });
});
