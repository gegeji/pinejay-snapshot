import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  askAgent,
  StaleHeartbeatAnswer,
  StuckDeliveryAnswer,
  TopErrorAgentGroupAnswer,
} from './__tests__/agent-readable/ask-model.js';
import {
  score,
  staleHeartbeatGroundTruth,
  stuckDeliveryGroundTruth,
  topErrorAgentGroupGroundTruth,
} from './__tests__/agent-readable/ground-truth.js';
import { startAgentPanel, type AgentPanel } from './__tests__/agent-readable/panel.js';

const enabled = !!process.env.RUN_AGENT_TESTS && !!process.env.ANTHROPIC_API_KEY;

const READS = [
  '/api/runtime-board/issues?states=firing,resolved,expired',
  '/api/runtime-board/events?limit=200',
  '/api/runtime-board/snapshot?view=shell',
];

async function readPanel(panel: AgentPanel): Promise<string> {
  const answers: Record<string, unknown> = {};
  for (const path of READS) {
    const res = await panel.get(path);
    if (res.status !== 200 || res.json === undefined) throw new Error(`GET ${path} → ${res.status}`);
    answers[`GET ${path}`] = res.json;
  }
  return JSON.stringify(answers);
}

describe.skipIf(!enabled)('agent readability through the panel API', () => {
  let panel: AgentPanel;

  beforeEach(async () => {
    panel = await startAgentPanel();
  });

  afterEach(async () => {
    await panel.close();
  });

  it('A. identify stuck deliveries', { timeout: 60_000 }, async () => {
    const fixture = await panel.seedFixture('stuck-delivery');

    const answer = await askAgent(
      await readPanel(panel),
      'List sessionIds and reasons of all permanent delivery cancellations in the last hour. Return {"items":[{"sessionId":string,"reason":string}]}.',
      StuckDeliveryAnswer,
    );

    const r = score(answer.items, stuckDeliveryGroundTruth(fixture), (x) => `${x.sessionId}|${x.reason}`);
    expect(r.precision, `precision=${r.precision}`).toBeGreaterThanOrEqual(0.9);
    expect(r.recall, `recall=${r.recall}`).toBeGreaterThanOrEqual(0.9);
  });

  it.skip('B. find sessions with stale heartbeat', { timeout: 60_000 }, async () => {
    const fixture = await panel.seedFixture('critical-overload');

    const answer = await askAgent(
      await readPanel(panel),
      'List sessionIds where the heartbeat is stale. Return {"items":[{"sessionId":string}]}.',
      StaleHeartbeatAnswer,
    );

    const r = score(answer.items, staleHeartbeatGroundTruth(fixture), (x) => x.sessionId);
    expect(r.precision, `precision=${r.precision} (must be 1.0)`).toBe(1.0);
    expect(r.recall, `recall=${r.recall}`).toBeGreaterThanOrEqual(0.9);
  });

  it('C. cross-entity reasoning', { timeout: 60_000 }, async () => {
    const fixture = await panel.seedFixture('causation-chain');

    const answer = await askAgent(
      await readPanel(panel),
      'Which agent_group_id has the most error-severity events in the last hour, and list the distinct event kinds it produced? Return {"agentGroupId":string,"kinds":[string]}.',
      TopErrorAgentGroupAnswer,
    );

    const expected = topErrorAgentGroupGroundTruth(fixture, Number.MAX_SAFE_INTEGER);
    expect(answer.agentGroupId).toBe(expected!.agentGroupId);
    const r = score(
      answer.kinds.map((k) => ({ k })),
      expected!.kinds.map((k) => ({ k })),
      (x) => x.k,
    );
    expect(r.precision).toBeGreaterThanOrEqual(0.9);
    expect(r.recall).toBeGreaterThanOrEqual(0.9);
  });
});
