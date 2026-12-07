import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EventView, IssueGroupView, SessionView } from '../../shared/contracts/shared/runtime-board-wire.js';
import type { GroupListItem } from '../../core/runtime-board/groups-list.js';
import { createPanelHandler, PANEL_LIMITS, type PanelReaders } from './handler.js';

const BEARERS: Record<string, string> = { 'bearer-a': 'group-a', 'bearer-b': 'group-b', 'bearer-admin': 'group-admin' };

function session(
  id: string,
  agentGroupId: string,
  lastActive: string,
  healthStatus: SessionView['healthStatus'] = 'idle',
) {
  return {
    id,
    agentGroupId,
    lastActive,
    healthStatus,
    containerStatus: 'idle',
    channelType: 'telegram',
  } as SessionView;
}

function event(id: string, agentGroupId: string | null): EventView {
  return {
    id,
    kind: 'agent.mcp-tool-error',
    severity: 'error',
    occurredAt: '2026-11-01T00:00:00.000Z',
    agentGroupId,
    sessionId: null,
    taskId: null,
    causationId: null,
    summary: 'synthetic',
    detail: {},
  };
}

const SESSIONS = [
  session('sa-1', 'group-a', '2026-11-03T00:00:00.000Z', 'stuck'),
  session('sa-2', 'group-a', '2026-11-02T00:00:00.000Z'),
  session('sb-1', 'group-b', '2026-11-04T00:00:00.000Z'),
  ...Array.from({ length: 60 }, (_, index) =>
    session(`sb-x${String(index).padStart(2, '0')}`, 'group-b', '2026-10-01T00:00:00.000Z'),
  ),
];

function readers(): PanelReaders & { [K in keyof PanelReaders]: ReturnType<typeof vi.fn> } {
  const problem = {
    issueKey: 'k1',
    title: 'Synthetic',
    occurrences: Array.from({ length: 30 }, (_, i) => event(`o${i}`, 'group-a')),
  };
  return {
    listProblems: vi.fn(() => ({ problems: [], complete: true, scannedEventCount: 0 })),
    getProblem: vi.fn(() => problem as unknown as IssueGroupView),
    eventChain: vi.fn((id: string) =>
      id === 'evt-a'
        ? [event('root-host', null), event('cause-b', 'group-b'), event('evt-a', 'group-a')]
        : id === 'evt-b'
          ? [event('evt-b', 'group-b')]
          : [],
    ),
    listEvents: vi.fn(() => ({ events: [], hasMore: false, nextBefore: null, nextBeforeId: null })),
    listSessions: vi.fn(() => SESSIONS),
    sessionGroup: vi.fn((id: string) => SESSIONS.find((entry) => entry.id === id)?.agentGroupId ?? null),
    sessionTurns: vi.fn((id: string) => ({
      session: { id, agentGroupId: 'x' },
      totalTurns: 0,
      turns: [],
      hasMore: false,
      nextCursor: null,
      readErrors: [],
    })),
    sessionUsage: vi.fn(() => ({
      turns: [],
      hasMore: false,
      nextCursor: null,
      total: { tokensIn: 0, tokensOut: 0, costUsd: null, costEstimated: false, turnCount: 0 },
      readError: null,
    })),
    usageSummary: vi.fn(() => ({}) as never),
    usageSeries: vi.fn(() => []),
    listGroups: vi.fn(() =>
      ['group-a', 'group-b', 'group-admin'].map(
        (agentGroupId) => ({ agentGroupId, name: agentGroupId }) as GroupListItem,
      ),
    ),
  } as never;
}

let settings: Record<string, string>;
let fake: ReturnType<typeof readers>;
let server: http.Server;
let base: string;

beforeEach(async () => {
  settings = {};
  fake = readers();
  server = http.createServer(
    createPanelHandler({
      resolveBearerIdentity: (bearer) =>
        BEARERS[bearer] ? { agentGroupId: BEARERS[bearer], sessionId: `session-of-${BEARERS[bearer]}` } : null,
      settings: (key) => settings[key],
      readers: fake,
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function get(bearer: string | null, path: string, method = 'GET') {
  const response = await fetch(base + path, {
    method,
    headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

describe('panel service identity and switch', () => {
  it('refuses a request without a known container bearer', async () => {
    expect((await get(null, '/panel/problems')).status).toBe(401);
    expect((await get('forged', '/panel/problems')).status).toBe(401);
  });

  it('refuses every read while PANEL_TOOLS is off, without a restart', async () => {
    settings.PANEL_TOOLS = 'off';
    const refused = await get('bearer-a', '/panel/sessions');
    expect(refused).toMatchObject({ status: 403, body: { ok: false, code: 'panel_tools_off' } });
    expect(fake.listSessions).not.toHaveBeenCalled();
    settings.PANEL_TOOLS = 'on';
    expect((await get('bearer-a', '/panel/sessions')).status).toBe(200);
  });

  it('serves only GET', async () => {
    expect((await get('bearer-a', '/panel/problems', 'POST')).status).toBe(405);
  });
});

describe('own group by default', () => {
  it('limits problem, event and usage reads to the caller group', async () => {
    const problems = await get('bearer-a', '/panel/problems?states=firing');
    expect(problems.status).toBe(200);
    expect(problems.body.scope).toEqual({ caller: 'group-a', agentGroupId: 'group-a', allGroups: false });
    expect(fake.listProblems).toHaveBeenCalledWith(
      expect.objectContaining({ agentGroupId: 'group-a', states: ['firing'] }),
    );
    await get('bearer-a', '/panel/events');
    expect(fake.listEvents).toHaveBeenCalledWith(expect.objectContaining({ agentGroupId: 'group-a' }));
    await get('bearer-a', '/panel/usage/summary');
    expect(fake.usageSummary).toHaveBeenCalledWith('group-a');
    await get('bearer-a', '/panel/usage/series?from=2026-11-01&to=2026-11-07');
    expect(fake.usageSeries).toHaveBeenCalledWith(expect.objectContaining({ agentGroupId: 'group-a' }));
  });

  it('refuses naming another group', async () => {
    for (const path of [
      '/panel/problems?agentGroupId=group-b',
      '/panel/events?agentGroupId=group-b',
      '/panel/sessions?agentGroupId=group-b',
      '/panel/usage/summary?agentGroupId=group-b',
      '/panel/usage/series?from=2026-11-01&to=2026-11-02&agentGroupId=group-b',
      '/panel/groups/status?agentGroupId=group-b',
    ]) {
      expect(await get('bearer-a', path), path).toMatchObject({ status: 403, body: { code: 'forbidden' } });
    }
    expect(fake.listProblems).not.toHaveBeenCalled();
    expect(fake.usageSummary).not.toHaveBeenCalled();
  });

  it('lists only its own sessions and groups', async () => {
    const sessions = await get('bearer-a', '/panel/sessions');
    expect(sessions.body.sessions.map((entry: SessionView) => entry.id)).toEqual(['sa-1', 'sa-2']);
    expect(sessions.body.total).toBe(2);
    const groups = await get('bearer-a', '/panel/groups');
    expect(groups.body.groups.map((group: GroupListItem) => group.agentGroupId)).toEqual(['group-a']);
  });

  it('reads its own session turns and usage, and refuses another group’s and unknown ids alike', async () => {
    expect((await get('bearer-a', '/panel/sessions/sa-1/turns')).status).toBe(200);
    expect((await get('bearer-a', '/panel/sessions/sa-1/usage')).status).toBe(200);
    const other = await get('bearer-a', '/panel/sessions/sb-1/turns');
    const unknown = await get('bearer-a', '/panel/sessions/nope/turns');
    expect(other).toMatchObject({ status: 403 });
    expect(unknown).toEqual(other);
    expect((await get('bearer-a', '/panel/sessions/sb-1/usage')).status).toBe(403);
    expect((await get('bearer-a', '/panel/events?sessionId=sb-1')).status).toBe(403);
    expect(fake.sessionTurns).toHaveBeenCalledTimes(1);
  });

  it('asks for problem detail projected from its own group', async () => {
    const detail = await get('bearer-a', '/panel/problems/k1');
    expect(fake.getProblem).toHaveBeenCalledWith('k1', 'group-a');
    expect(detail.body.problem.occurrences).toHaveLength(PANEL_LIMITS.problemOccurrences);
    expect(detail.body.problem.occurrencesOmitted).toBe(30 - PANEL_LIMITS.problemOccurrences);
  });

  it('keeps only its own links of a causal chain and refuses another group’s event', async () => {
    const chain = await get('bearer-a', '/panel/events/evt-a/chain');
    expect(chain.body.events.map((entry: EventView) => entry.id)).toEqual(['evt-a']);
    expect(chain.body.omittedEvents).toBe(2);
    const other = await get('bearer-a', '/panel/events/evt-b/chain');
    const missing = await get('bearer-a', '/panel/events/none/chain');
    expect(other.status).toBe(403);
    expect(missing).toEqual(other);
  });
});

describe('allowlisted groups', () => {
  beforeEach(() => {
    settings.PANEL_TOOLS_ALL_GROUPS = 'group-x, group-admin';
  });

  it('read every group or one named group', async () => {
    const all = await get('bearer-admin', '/panel/problems');
    expect(all.body.scope).toEqual({ caller: 'group-admin', agentGroupId: null, allGroups: true });
    expect(fake.listProblems).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ agentGroupId: expect.anything() }),
    );
    await get('bearer-admin', '/panel/problems?agentGroupId=group-b');
    expect(fake.listProblems).toHaveBeenLastCalledWith(expect.objectContaining({ agentGroupId: 'group-b' }));
    await get('bearer-admin', '/panel/problems/k1');
    expect(fake.getProblem).toHaveBeenLastCalledWith('k1', undefined);
    const chain = await get('bearer-admin', '/panel/events/evt-a/chain');
    expect(chain.body.events).toHaveLength(3);
    const groups = await get('bearer-admin', '/panel/groups');
    expect(groups.body.groups).toHaveLength(3);
    expect((await get('bearer-admin', '/panel/sessions/sb-1/usage')).status).toBe(200);
  });

  it('still need the conversation grant for another group’s turns', async () => {
    expect((await get('bearer-admin', '/panel/sessions/sb-1/turns')).status).toBe(403);
    settings.PANEL_TOOLS_CONVERSATION_GROUPS = 'group-admin';
    expect((await get('bearer-admin', '/panel/sessions/sb-1/turns')).status).toBe(200);
    expect((await get('bearer-admin', '/panel/sessions/nope/turns')).status).toBe(404);
  });

  it('do not widen a group that is not listed', async () => {
    expect((await get('bearer-b', '/panel/problems?agentGroupId=group-a')).status).toBe(403);
  });
});

describe('page bounds', () => {
  beforeEach(() => {
    settings.PANEL_TOOLS_ALL_GROUPS = 'group-admin';
  });

  it('clamps page sizes to their maximum and pages sessions by offset', async () => {
    await get('bearer-admin', '/panel/problems?limit=1000');
    expect(fake.listProblems).toHaveBeenLastCalledWith(expect.objectContaining({ limit: PANEL_LIMITS.problems.max }));
    await get('bearer-admin', '/panel/events?limit=1000');
    expect(fake.listEvents).toHaveBeenLastCalledWith(expect.objectContaining({ limit: PANEL_LIMITS.events.max }));
    await get('bearer-admin', '/panel/sessions/sb-1/usage?limit=1000');
    expect(fake.sessionUsage).toHaveBeenLastCalledWith('sb-1', { limit: PANEL_LIMITS.sessionUsage.max });
    settings.PANEL_TOOLS_CONVERSATION_GROUPS = 'group-admin';
    await get('bearer-admin', '/panel/sessions/sb-1/turns?limit=1000&cursor=c1');
    expect(fake.sessionTurns).toHaveBeenLastCalledWith('sb-1', { limit: PANEL_LIMITS.turns.max, cursor: 'c1' });

    const first = await get('bearer-admin', '/panel/sessions?limit=1000');
    expect(first.body.sessions).toHaveLength(PANEL_LIMITS.sessions.max);
    expect(first.body.total).toBe(SESSIONS.length);
    expect(first.body.sessions[0].id).toBe('sb-1');
    expect(first.body.nextOffset).toBe(PANEL_LIMITS.sessions.max);
    const last = await get('bearer-admin', `/panel/sessions?offset=${first.body.nextOffset}`);
    expect(last.body.sessions).toHaveLength(SESSIONS.length - PANEL_LIMITS.sessions.max);
    expect(last.body.nextOffset).toBeNull();
    const stuck = await get('bearer-admin', '/panel/sessions?health=stuck');
    expect(stuck.body.sessions.map((entry: SessionView) => entry.id)).toEqual(['sa-1']);
  });

  it('rejects bad page arguments and over-long series', async () => {
    for (const path of [
      '/panel/problems?limit=0',
      '/panel/sessions?offset=-1',
      '/panel/problems?states=broken',
      '/panel/sessions?health=sleepy',
      '/panel/usage/series?from=2026-01-01&to=2026-04-03',
      '/panel/usage/series?from=2024-01-01&to=2026-01-31&granularity=month',
      '/panel/usage/series?from=2026-02-01&to=2026-01-01',
      '/panel/usage/series?from=yesterday&to=2026-01-01',
    ]) {
      expect(await get('bearer-admin', path), path).toMatchObject({ status: 400, body: { code: 'invalid_query' } });
    }
    expect((await get('bearer-admin', '/panel/usage/series?from=2026-01-01&to=2026-04-02')).status).toBe(200);
    expect(
      (await get('bearer-admin', '/panel/usage/series?from=2024-02-01&to=2026-01-31&granularity=month')).status,
    ).toBe(200);
  });
});

describe('group status', () => {
  it('counts the group’s sessions by health and its firing problems', async () => {
    fake.listProblems.mockReturnValue({
      problems: [{ issueKey: 'k1', title: 'T', lastSeenAt: '2026-11-01T00:00:00.000Z', occurrenceCount: 2 }],
      complete: true,
      scannedEventCount: 1,
    });
    const status = await get('bearer-a', '/panel/groups/status');
    expect(status.body.group.agentGroupId).toBe('group-a');
    expect(status.body.sessions.byHealth).toMatchObject({ stuck: 1, idle: 1 });
    expect(status.body.firingProblems).toMatchObject({ count: 1, countIsLowerBound: false });
    expect(fake.listProblems).toHaveBeenCalledWith(
      expect.objectContaining({ agentGroupId: 'group-a', states: ['firing'] }),
    );
  });
});
