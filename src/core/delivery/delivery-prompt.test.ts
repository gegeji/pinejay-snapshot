import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '../../shared/types.js';

const fixtures = vi.hoisted(() => ({
  running: [] as Session[],
  stored: new Map<string, Session>(),
}));

vi.mock('../../shared/db/sessions.js', () => ({
  getRunningSessions: () => fixtures.running,
  getSession: (id: string) => fixtures.stored.get(id),
}));

import { requestPromptDelivery, selectActivePollSessions } from './delivery-prompt.js';

function session(id: string, status: Session['status'] = 'active'): Session {
  return { id, agent_group_id: `agent-${id}`, status } as Session;
}

const ids = (sessions: Session[]) => sessions.map((s) => s.id);
const idle = () => false;

describe('selectActivePollSessions', () => {
  beforeEach(() => {
    selectActivePollSessions(idle);
    fixtures.running = [session('running')];
    fixtures.stored = new Map([
      ['running', session('running')],
      ['idle', session('idle')],
      ['closed', session('closed', 'closed' as Session['status'])],
    ]);
    selectActivePollSessions(idle);
  });

  it('returns only the running sessions when nothing was requested', () => {
    expect(ids(selectActivePollSessions(idle))).toEqual(['running']);
  });

  it('adds a requested session without a container once, then forgets the request', () => {
    requestPromptDelivery('idle');
    requestPromptDelivery('idle');
    expect(ids(selectActivePollSessions(idle))).toEqual(['running', 'idle']);
    expect(ids(selectActivePollSessions(idle))).toEqual(['running']);
  });

  it('does not list a running session twice when it is also requested', () => {
    requestPromptDelivery('running');
    expect(ids(selectActivePollSessions(idle))).toEqual(['running']);
  });

  it('skips sessions that are not active or no longer exist', () => {
    requestPromptDelivery('closed');
    requestPromptDelivery('gone');
    expect(ids(selectActivePollSessions(idle))).toEqual(['running']);
  });

  it('keeps the request of a session another drain holds until that drain ends', () => {
    requestPromptDelivery('idle');
    expect(ids(selectActivePollSessions((id) => id === 'idle'))).toEqual(['running']);
    expect(ids(selectActivePollSessions(idle))).toEqual(['running', 'idle']);
  });
});
