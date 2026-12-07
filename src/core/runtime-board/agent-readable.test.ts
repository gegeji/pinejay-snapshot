import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  score,
  stuckDeliveryGroundTruth,
  topErrorAgentGroupGroundTruth,
} from './__tests__/agent-readable/ground-truth.js';
import { startAgentPanel, type AgentPanel, type AgentResponse } from './__tests__/agent-readable/panel.js';

const FIRING_ISSUES = '/api/runtime-board/issues?states=firing';
const ISSUE_HISTORY = '/api/runtime-board/issues?states=firing,resolved,expired';
const ERROR_EVENTS = '/api/runtime-board/events?severities=error&limit=200';
const SESSIONS = '/api/runtime-board/snapshot?view=shell';
const USAGE_SUMMARY = '/api/runtime-board/usage/summary';

interface IssueView {
  issueKey: string;
  state: string;
  occurrenceCount: number;
  affectedSessionIds: string[];
  silencedUntil: string | null;
  occurrences: { kind: string; sessionId: string | null; detail: Record<string, unknown> }[];
}

interface EventView {
  kind: string;
  severity: string;
  agentGroupId: string | null;
}

function expectJson(res: AgentResponse): void {
  expect(res.status, res.text.slice(0, 200)).toBe(200);
  expect(res.contentType).toMatch(/^application\/json/);
  expect(res.json, 'body parses as JSON').toBeTypeOf('object');
  expect(res.text.trimStart().startsWith('<')).toBe(false);
}

let panel: AgentPanel;

beforeEach(async () => {
  panel = await startAgentPanel();
});

afterEach(async () => {
  await panel.close();
});

describe('agent credential access', () => {
  it('reads every diagnostic endpoint as JSON with only the Bearer credential', async () => {
    await panel.seedFixture('stuck-delivery');
    panel.seedSession('sess_agent_reader', 'agent_reader_group');
    for (const path of [FIRING_ISSUES, ISSUE_HISTORY, ERROR_EVENTS, SESSIONS, USAGE_SUMMARY]) {
      const anonymous = await panel.anonymous('GET', path);
      expect(anonymous.status, path).toBe(403);
      expectJson(await panel.get(path));
    }
  });

  it('refuses writes with a read credential and audits each request under its name', async () => {
    await panel.seedFixture('stuck-delivery');
    const history = (await panel.get(ISSUE_HISTORY)).json as { issues: IssueView[] };
    const issueKey = history.issues[0]!.issueKey;

    const ack = await panel.request('POST', `/api/runtime-board/issues/${encodeURIComponent(issueKey)}/ack`, {
      'content-type': 'application/json',
    });
    expect(ack.status).toBe(403);
    expect(ack.json).toMatchObject({ error: 'agent_credential_read_only' });
    const after = (await panel.get(`/api/runtime-board/issues/${encodeURIComponent(issueKey)}`)).json as IssueView;
    expect(after.silencedUntil).toBeNull();

    expect(panel.credential).toMatchObject({ name: 'diagnostic-reader', scope: 'read' });
    const audit = await panel.audit();
    expect(audit).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: 'GET', path: '/api/runtime-board/issues', httpStatus: 200 }),
        expect.objectContaining({ method: 'POST', status: 'rejected', httpStatus: 403 }),
      ]),
    );
  });
});

describe('diagnosis from the API answers alone', () => {
  it('stuck deliveries: issue detail names every cancelled session and its reason', async () => {
    const fixture = await panel.seedFixture('stuck-delivery');

    const firing = await panel.get(FIRING_ISSUES);
    expectJson(firing);
    expect(firing.json).toMatchObject({ issues: expect.any(Array), complete: true });

    const history = (await panel.get(ISSUE_HISTORY)).json as { issues: IssueView[] };
    const found: { sessionId: string; reason: string }[] = [];
    for (const issue of history.issues) {
      const detail = await panel.get(`/api/runtime-board/issues/${encodeURIComponent(issue.issueKey)}`);
      expectJson(detail);
      for (const occurrence of (detail.json as IssueView).occurrences) {
        if (occurrence.kind !== 'delivery.permanent-cancelled') continue;
        found.push({ sessionId: String(occurrence.sessionId), reason: String(occurrence.detail.reason) });
      }
    }

    const expected = stuckDeliveryGroundTruth(fixture);
    const r = score(found, expected, (x) => `${x.sessionId}|${x.reason}`);
    expect(r).toEqual({ precision: 1, recall: 1 });
  });

  it('cross-entity: error events name the group with the most error kinds and those kinds', async () => {
    const fixture = await panel.seedFixture('causation-chain');

    const res = await panel.get(ERROR_EVENTS);
    expectJson(res);
    const { events, hasMore } = res.json as { events: EventView[]; hasMore: boolean };
    expect(hasMore).toBe(false);
    const kindsByGroup = new Map<string, Set<string>>();
    for (const event of events) {
      expect(event.severity).toBe('error');
      if (!event.agentGroupId) continue;
      const kinds = kindsByGroup.get(event.agentGroupId) ?? new Set<string>();
      kinds.add(event.kind);
      kindsByGroup.set(event.agentGroupId, kinds);
    }
    const [group, kinds] = [...kindsByGroup].sort((a, b) => b[1].size - a[1].size)[0]!;

    expect({ agentGroupId: group, kinds: [...kinds].sort() }).toEqual(
      topErrorAgentGroupGroundTruth(fixture, Number.MAX_SAFE_INTEGER),
    );
  });

  it('session list and usage summary carry the session, its health and its usage', async () => {
    panel.seedSession('sess_agent_reader', 'agent_reader_group');

    const snapshot = (await panel.get(SESSIONS)).json as {
      entities: { sessions: { id: string; agentGroupId: string; healthStatus: string; containerStatus: string }[] };
    };
    expect(snapshot.entities.sessions).toEqual([
      expect.objectContaining({
        id: 'sess_agent_reader',
        agentGroupId: 'agent_reader_group',
        healthStatus: expect.any(String),
        containerStatus: expect.any(String),
      }),
    ]);

    const usage = (await panel.get(USAGE_SUMMARY)).json as { allTime: { turnCount: number; tokensIn: number } };
    expect(usage.allTime.turnCount).toBe(3);
    expect(usage.allTime.tokensIn).toBeGreaterThan(0);
  });
});
