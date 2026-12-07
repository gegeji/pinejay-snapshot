import { describe, expect, it, vi } from 'vitest';

import { advanceMaintenanceHolder } from './maintenance-holder.js';

const STARTED_AT = '2026-08-07T14:34:03.000Z';

describe('maintenance holder owner-loss state machine', () => {
  it('retains the live holder and lock across an unknown observation', () => {
    const release = vi.fn(() => true);

    expect(advanceMaintenanceHolder({ status: 'unknown', error: 'transient ps failure' }, STARTED_AT, release)).toEqual(
      {
        state: 'owner-unknown',
        error: 'transient ps failure',
      },
    );
    expect(advanceMaintenanceHolder({ status: 'running', pidStartedAt: STARTED_AT }, STARTED_AT, release)).toEqual({
      state: 'owner-running',
    });
    expect(release).not.toHaveBeenCalled();
  });

  it('waits for protected writers after the owner disappears and releases only when they are gone', () => {
    const release = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);

    expect(advanceMaintenanceHolder({ status: 'missing' }, STARTED_AT, release)).toEqual({
      state: 'waiting-for-writers',
    });
    expect(advanceMaintenanceHolder({ status: 'missing' }, STARTED_AT, release)).toEqual({ state: 'released' });
    expect(release).toHaveBeenCalledTimes(2);
  });

  it('treats PID reuse like owner loss and retains the lock when writer enumeration is inconclusive', () => {
    const release = vi.fn(() => {
      throw new Error('cannot enumerate process group');
    });

    expect(
      advanceMaintenanceHolder({ status: 'running', pidStartedAt: '2026-08-07T14:34:04.000Z' }, STARTED_AT, release),
    ).toEqual({ state: 'waiting-for-writers', error: 'cannot enumerate process group' });
  });
});
