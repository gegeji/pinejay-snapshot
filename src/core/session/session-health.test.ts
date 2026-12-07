import { describe, expect, it } from 'vitest';

import { summarizeSessionHealth } from './session-health.js';

describe('summarizeSessionHealth', () => {
  it('flags stale heartbeat that does not belong to current incarnation', () => {
    const summary = summarizeSessionHealth({
      sessionId: 'sess-1',
      agentGroupId: 'chronicle_agent',
      logicalChannelId: 'chronicle',
      container: {
        status: 'running',
        incarnationId: 'inc-current',
        heartbeat: {
          status: 'stale-incarnation',
          validForCurrentIncarnation: false,
          incarnationId: 'inc-old',
          startedAtMs: 1,
          lastSeenAtMs: 1,
        },
      },
      inbound: { pendingDue: 1, pendingFuture: 0, processing: 0 },
      outbound: { undelivered: 0, retryingDelivery: 2, cancelledDelivery: 1, failedDelivery: 1 },
      lastMessages: [],
    });

    expect(summary).toContain('heartbeat_valid: false');
    expect(summary).toContain('pending_due: 1');
    expect(summary).toContain('retrying_delivery: 2');
    expect(summary).toContain('cancelled_delivery: 1');
    expect(summary).toContain('failed_delivery: 1');
  });
});
