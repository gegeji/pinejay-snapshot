import { describe, expect, it } from 'vitest';
import type { AgentGroupView, SessionView } from '../../types-snapshot-v2';
import { agentTarget, buildNavAgents, filterAgents, isExpandable, splitSections } from './agentsModel';

const NOW = Date.parse('2026-11-28T12:00:00Z');
const daysAgo = (n: number) => new Date(NOW - n * 24 * 60 * 60 * 1000).toISOString();

function group(id: string, name: string): AgentGroupView {
  return { id, name, folder: id, archived: false };
}

function session(id: string, agentGroupId: string, over: Partial<SessionView> = {}): SessionView {
  return {
    id,
    agentGroupId,
    displayName: id,
    channelType: 'telegram',
    containerStatus: 'stopped',
    healthStatus: 'idle',
    lastActive: daysAgo(1),
    heartbeat: { exists: true, mtime: null, stale: false },
    ...over,
  } as SessionView;
}

describe('the agents column model', () => {
  const groups = [group('a', 'Alpha'), group('b', 'Beta'), group('c', 'Gamma'), group('d', 'Delta')];
  const sessions = [
    session('a-1', 'a', { displayName: 'chat', lastActive: daysAgo(0.1), healthStatus: 'running' }),
    session('a-0', 'a', { displayName: 'chat', lastActive: daysAgo(3) }),
    session('a-2', 'a', { displayName: 'group chat', channelType: 'wechat', lastActive: daysAgo(2) }),
    session('b-bg', 'b', { channelType: null, lastActive: daysAgo(1) }),
    session('c-audit', 'c', { channelType: 'auditor', lastActive: daysAgo(40) }),
    session('d-1', 'd', { displayName: 'only', lastActive: daysAgo(5) }),
  ];
  const agents = buildNavAgents(groups, sessions);
  const byId = new Map(agents.map((agent) => [agent.id, agent]));

  it('lists conversations per channel and counts sessions without a channel or on the auditor channel as background', () => {
    expect(byId.get('a')?.conversations.map((row) => row.sessionId)).toEqual(['a-1', 'a-2']);
    expect(byId.get('a')?.hasBackground).toBe(false);
    expect(byId.get('b')?.conversations).toEqual([]);
    expect(byId.get('b')?.hasBackground).toBe(true);
    expect(byId.get('c')?.hasBackground).toBe(true);
    expect(byId.get('a')?.running).toBe(true);
  });

  it('counts task runs as background even when they ran in a conversation', () => {
    const withTasks = buildNavAgents(groups, sessions, new Set(['d']));
    expect(withTasks.find((agent) => agent.id === 'd')?.hasBackground).toBe(true);
  });

  it('splits agents into the last 14 days by activity and the rest', () => {
    const sections = splitSections(agents, NOW);
    expect(sections.recent.map((agent) => agent.id)).toEqual(['a', 'b', 'd']);
    expect(sections.older.map((agent) => agent.id)).toEqual(['c']);
    expect(sections.runningCount).toBe(1);
  });

  it('opens several conversations, or a conversation beside background runs, into child rows', () => {
    expect(isExpandable(byId.get('a')!)).toBe(true);
    expect(isExpandable(byId.get('b')!)).toBe(false);
    expect(isExpandable(byId.get('d')!)).toBe(false);
    expect(isExpandable({ ...byId.get('d')!, hasBackground: true })).toBe(true);
    expect(agentTarget(byId.get('d')!)).toEqual({ kind: 'conversation', sessionId: 'd-1' });
    expect(agentTarget(byId.get('b')!)).toEqual({ kind: 'runs' });
  });

  it('finds agents by their name or by a conversation name', () => {
    expect(filterAgents(agents, 'gam').map((agent) => agent.id)).toEqual(['c']);
    const byConversation = filterAgents(agents, 'group');
    expect(byConversation.map((agent) => agent.id)).toEqual(['a']);
    expect(byConversation[0].conversations.map((row) => row.name)).toEqual(['group chat']);
  });

  it('leaves archived agents out', () => {
    expect(buildNavAgents([{ ...group('x', 'X'), archived: true }], []).length).toBe(0);
  });
});
