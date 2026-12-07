import { describe, it, expect } from 'vitest';
import {
  stuckDeliveryGroundTruth,
  staleHeartbeatGroundTruth,
  topErrorAgentGroupGroundTruth,
  score,
  readFixture as fixture,
} from './ground-truth.js';

describe('agent-readable ground truth', () => {
  it('stuck delivery yields 6 sessionId+reason pairs', () => {
    const out = stuckDeliveryGroundTruth(fixture('stuck-delivery'));
    expect(out).toHaveLength(6);
    expect(out.every((x) => x.reason === 'channel-not-engaged')).toBe(true);
  });

  it('stale heartbeat returns the 3 synthetic ids', () => {
    const out = staleHeartbeatGroundTruth(fixture('critical-overload'));
    expect(out.map((x) => x.sessionId).sort()).toEqual(['sess_stale_a', 'sess_stale_b', 'sess_stale_c']);
  });

  it('top error agent group picks feed_intel from causation-chain', () => {
    const out = topErrorAgentGroupGroundTruth(fixture('causation-chain'), Number.MAX_SAFE_INTEGER);
    expect(out?.agentGroupId).toBe('feed_intel');
    expect(out?.kinds).toContain('delivery.permanent-cancelled');
    expect(out?.kinds).toContain('container.exited');
  });

  it('score computes precision/recall correctly', () => {
    const r = score([{ id: 'a' }, { id: 'b' }, { id: 'c' }], [{ id: 'a' }, { id: 'b' }, { id: 'd' }], (x) => x.id);
    expect(r.precision).toBeCloseTo(2 / 3);
    expect(r.recall).toBeCloseTo(2 / 3);
  });
});
