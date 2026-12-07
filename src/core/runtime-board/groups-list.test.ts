import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { seedGroupConfig } from '../../shared/groups-host/group-config-test-support.js';

import { closeDb } from '../../shared/db/connection.js';
import { getDb } from '../../shared/db/connection.js';
import { createAgentGroup, getAgentGroupDependencies, setAgentGroupArchived } from '../../shared/db/agent-groups.js';
import { queryGroupsList } from './groups-list.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

function query(options: { includeArchived?: boolean } = {}) {
  return queryGroupsList(options);
}

beforeEach(() => {
  initMigratedTestDb();
});

afterEach(() => closeDb());

function makeGroup(id: string, name: string, folder: string): void {
  createAgentGroup({ id, name, folder, created_at: '2026-07-01T00:00:00.000Z' });
}

function setRoutes(
  id: string,
  routes: Record<string, { channel: 'codex-oauth' | 'claude-oauth'; model: string }>,
  defaultRoute = 'primary',
): void {
  seedGroupConfig(id, { runtimeRoutes: { defaultRoute, routes } });
}

function bindChannel(mgId: string, agentGroupId: string): void {
  const db = getDb();
  db.prepare('INSERT INTO messaging_groups (id, channel_type, platform_id, created_at) VALUES (?, ?, ?, ?)').run(
    mgId,
    'tg',
    `plat-${mgId}`,
    '2026-07-01T00:00:00.000Z',
  );
  db.prepare(
    'INSERT INTO messaging_group_agents (id, messaging_group_id, agent_group_id, created_at) VALUES (?, ?, ?, ?)',
  ).run(`mga-${mgId}`, mgId, agentGroupId, '2026-07-01T00:00:00.000Z');
}

function addSession(id: string, agentGroupId: string, status: string, lastActive: string | null): void {
  getDb()
    .prepare('INSERT INTO sessions (id, agent_group_id, status, last_active, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, agentGroupId, status, lastActive, '2026-07-01T00:00:00.000Z');
}

describe('getAgentGroupDependencies', () => {
  it('counts bound channels, sessions, and last activity', () => {
    makeGroup('g1', 'One', 'one');
    bindChannel('m1', 'g1');
    bindChannel('m2', 'g1');
    addSession('s1', 'g1', 'active', '2026-07-02T10:00:00.000Z');
    addSession('s2', 'g1', 'closed', '2026-07-01T09:00:00.000Z');

    const deps = getAgentGroupDependencies('g1');
    expect(deps.boundChannels).toBe(2);
    expect(deps.sessions).toBe(2);
    expect(deps.activeSessions).toBe(1);
    expect(deps.lastActive).toBe('2026-07-02T10:00:00.000Z');
  });

  it('is all-zero / null for a bare group with no referrers', () => {
    makeGroup('g2', 'Two', 'two');
    const deps = getAgentGroupDependencies('g2');
    expect(deps.boundChannels).toBe(0);
    expect(deps.sessions).toBe(0);
    expect(deps.activeSessions).toBe(0);
    expect(deps.lastActive).toBeNull();
    expect(deps.destinationsOutbound).toBe(0);
    expect(deps.members).toBe(0);
    expect(deps.logicalChannels).toBe(0);
    expect(deps.pendingSenderApprovals).toBe(0);
  });
});

describe('queryGroupsList management view', () => {
  it('returns every group name-ordered with provider/effort + counts', () => {
    makeGroup('gb', 'Beta', 'beta');
    makeGroup('ga', 'Alpha', 'alpha');
    seedGroupConfig('ga', { effort: 'high' });
    setRoutes('ga', { primary: { channel: 'codex-oauth', model: 'gpt-test-route' } });
    bindChannel('m1', 'ga');
    addSession('s1', 'ga', 'active', '2026-07-02T00:00:00.000Z');

    const { groups } = query();
    expect(groups.map((g) => g.agentGroupId)).toEqual(['ga', 'gb']);

    const alpha = groups[0];
    expect(alpha.provider).toBe('codex');
    expect(alpha.modelRoutes).toEqual([{ provider: 'codex', model: 'gpt-test-route' }]);
    expect(alpha.effort).toBe('high');
    expect(alpha.hasConfigRow).toBe(true);
    expect(alpha.boundChannels).toBe(1);
    expect(alpha.sessions).toBe(1);
    expect(alpha.lastActive).toBe('2026-07-02T00:00:00.000Z');

    const beta = groups[1];
    expect(beta.provider).toBe('unconfigured');
    expect(beta.modelRoutes).toEqual([]);
    expect(beta.hasConfigRow).toBe(false);
    expect(beta.boundChannels).toBe(0);
  });

  it('reports an unconfigured group instead of inventing a Provider and model', () => {
    createAgentGroup({
      id: 'gl',
      name: 'Legacy',
      folder: 'legacy',
      created_at: '2026-07-01T00:00:00.000Z',
    });
    const { groups } = query();
    expect(groups[0].provider).toBe('unconfigured');
    expect(groups[0].modelRoutes).toEqual([]);
    expect(groups[0].hasConfigRow).toBe(false);
  });

  it('reports both pinned model slots for a cross-provider Chronicle group', () => {
    makeGroup('chronicle_adjudicator', '核查官', 'chronicle_adjudicator');
    seedGroupConfig('chronicle_adjudicator', {
      effort: 'xhigh',
    });
    setRoutes('chronicle_adjudicator', {
      primary: { channel: 'codex-oauth', model: 'gpt-5.6-terra' },
      'claude-session': { channel: 'claude-oauth', model: 'claude-sonnet-4-6' },
    });

    const { groups } = query();
    expect(groups[0].modelRoutes).toEqual([
      { provider: 'codex', model: 'gpt-5.6-terra' },
      { provider: 'claude', model: 'claude-sonnet-4-6' },
    ]);
  });

  it('derives category from folder pattern (display-classification)', () => {
    makeGroup('gbook', 'Book', 'qa_book_dune');
    makeGroup('ggen', 'Generic', 'qa_generic_topic_astro');
    makeGroup('gcourse', 'Course', 'course_algebra');
    makeGroup('gadmin', 'Admin', 'chronicle_agent');

    const { groups } = query();
    const byId = new Map(groups.map((g) => [g.agentGroupId, g.category]));
    expect(byId.get('gbook')).toBe('book-qa');
    expect(byId.get('ggen')).toBe('general-qa');
    expect(byId.get('gcourse')).toBe('teaching');
    expect(byId.get('gadmin')).toBe('admin');
  });

  it('excludes archived groups by default and includes them with archivedAt when explicitly asked (group-archive)', () => {
    makeGroup('active', 'Active', 'active');
    makeGroup('retired', 'Retired', 'retired');
    setAgentGroupArchived('retired', '2026-07-15T00:00:00.000Z');

    const defaultView = query();
    expect(defaultView.groups.map((g) => g.agentGroupId)).toEqual(['active']);
    expect(defaultView.groups[0].archivedAt).toBeNull();

    const withArchived = query({ includeArchived: true });
    expect(withArchived.groups.map((g) => g.agentGroupId)).toEqual(['active', 'retired']);
    const retired = withArchived.groups.find((g) => g.agentGroupId === 'retired')!;
    expect(retired.archivedAt).toBe('2026-07-15T00:00:00.000Z');
  });
});
