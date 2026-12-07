import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createAgentGroup } from '../db/agent-groups.js';
import { closeDb, getDb } from '../db/connection.js';
import { createSession } from '../db/sessions.js';
import {
  GroupConfigConflictError,
  getCurrentGroupConfig,
  getCurrentGroupConfigRevisionId,
} from './config-revisions.js';
import { saveGroupConfig, type GroupConfigPatch } from './group-config-save.js';
import type { RuntimeRoutesConfig } from './runtime-routes.js';
import { initMigratedTestDb } from '../db/__tests__/migrated-test-db.js';

const ROUTES: RuntimeRoutesConfig = {
  defaultRoute: 'primary',
  routes: {
    primary: { channel: 'codex-oauth', model: 'gpt-5.6-terra' },
    claude: { channel: 'claude-oauth', model: 'claude-sonnet-4-6' },
  },
};

function save(patch: GroupConfigPatch, operationId: string, expected = getCurrentGroupConfigRevisionId('g1')) {
  return saveGroupConfig({
    agentGroupId: 'g1',
    patch,
    actor: 'test',
    source: 'test',
    reason: 'test',
    operationId,
    expectedRevisionId: expected,
  });
}

function revisionCount(): number {
  return (
    getDb().prepare('SELECT COUNT(*) AS n FROM group_config_revisions WHERE agent_group_id = ?').get('g1') as {
      n: number;
    }
  ).n;
}

beforeEach(() => {
  initMigratedTestDb();
  createAgentGroup({ id: 'g1', name: 'g1', folder: 'g1', created_at: '2026-11-20' });
  save({ runtimeRoutes: ROUTES }, 'seed', null);
});
afterEach(() => closeDb());

describe('saveGroupConfig', () => {
  it('writes every field of one save as one revision and moves the single current pointer', () => {
    const before = getCurrentGroupConfigRevisionId('g1');
    const result = save(
      {
        effort: 'high',
        skills: ['a'],
        mcpTools: [],
        packagesApt: ['git'],
        cliScope: 'global',
        urlPrefetch: true,
        additionalMounts: [{ hostPath: '/tmp/x', containerPath: 'x', readonly: true }],
      },
      'one-save',
    );
    expect(result.outcome).toBe('created');
    expect(getCurrentGroupConfigRevisionId('g1')).toBe(result.revisionId);
    expect(result.revisionId).not.toBe(before);
    expect(revisionCount()).toBe(2);
    expect(getCurrentGroupConfig('g1')!.config).toMatchObject({
      runtimeRoutes: ROUTES,
      effort: 'high',
      skills: ['a'],
      mcpTools: [],
      packages: { apt: ['git'], npm: [] },
      cliScope: 'global',
      urlPrefetch: true,
    });
  });

  it('never stores the runtime, model or image tag beside the routes', () => {
    const stored = JSON.parse(
      (
        getDb().prepare('SELECT config_json FROM group_config_revisions WHERE agent_group_id = ?').get('g1') as {
          config_json: string;
        }
      ).config_json,
    ) as Record<string, unknown>;
    for (const key of ['provider', 'model', 'codexServiceTier', 'imageTag', 'agentGroupId', 'groupName']) {
      expect(stored).not.toHaveProperty(key);
    }
  });

  it('refuses a save against an older revision and writes nothing', () => {
    const stale = getCurrentGroupConfigRevisionId('g1');
    save({ effort: 'low' }, 'newer');
    expect(() => save({ effort: 'high' }, 'stale', stale)).toThrow(GroupConfigConflictError);
    expect(getCurrentGroupConfig('g1')!.config.effort).toBe('low');
  });

  it('clears session pins naming a route the new configuration drops, in the same save', () => {
    for (const [id, pin] of [
      ['s-claude', 'claude'],
      ['s-primary', 'primary'],
    ] as const) {
      createSession({
        id,
        agent_group_id: 'g1',
        messaging_group_id: null,
        thread_id: id,
        runtime_route_id: pin,
        status: 'active',
        container_status: 'stopped',
        last_active: null,
        created_at: '2026-11-20',
      });
    }
    save({ runtimeRoutes: { defaultRoute: 'primary', routes: { primary: ROUTES.routes.primary } } }, 'drop-claude');
    expect(getDb().prepare('SELECT id, runtime_route_id FROM sessions ORDER BY id').all()).toEqual([
      { id: 's-claude', runtime_route_id: null },
      { id: 's-primary', runtime_route_id: 'primary' },
    ]);
  });

  it('replays the same operation instead of writing a second revision', () => {
    const first = save({ effort: 'high' }, 'replay-me');
    const again = save({ effort: 'high' }, 'replay-me', null);
    expect(again).toMatchObject({ outcome: 'replayed', revisionId: first.revisionId });
    expect(revisionCount()).toBe(2);
  });

  it('refuses an operation id reused with different content', () => {
    save({ effort: 'high' }, 'reused');
    let error: unknown;
    try {
      save({ effort: 'low' }, 'reused');
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(GroupConfigConflictError);
    expect((error as GroupConfigConflictError).reason).toBe('operation-payload-mismatch');
    expect(getCurrentGroupConfig('g1')!.config.effort).toBe('high');
  });

  it('refuses a configuration that does not validate and writes nothing', () => {
    const invalid = {
      defaultRoute: 'primary',
      routes: { primary: { channel: 'codex-api-key', model: 'gpt-5.6-terra' } },
    } as unknown as RuntimeRoutesConfig;
    expect(() => save({ runtimeRoutes: invalid }, 'no-outlet')).toThrow();
    expect(() =>
      save(
        {
          runtimeRoutes: {
            defaultRoute: 'primary',
            routes: { primary: { channel: 'gemini', model: 'g' } },
          } as unknown as RuntimeRoutesConfig,
        },
        'gemini',
      ),
    ).toThrow();
    expect(revisionCount()).toBe(1);
    expect(getCurrentGroupConfig('g1')!.config.runtimeRoutes).toEqual(ROUTES);
  });

  it('keeps the destination scope through a save that does not name it, and clears it with null', () => {
    save({ destinationScope: 'origin' }, 'scope-origin');
    save({ effort: 'low' }, 'panel-effort');
    expect(getCurrentGroupConfig('g1')!.config).toMatchObject({ destinationScope: 'origin', effort: 'low' });
    save({ destinationScope: null }, 'scope-clear');
    expect(getCurrentGroupConfig('g1')!.config.destinationScope).toBeUndefined();
  });

  it('writes no revision for a save without fields', () => {
    expect(save({}, 'empty')).toEqual({ outcome: 'unchanged', revisionId: null, revisionNumber: null });
    expect(revisionCount()).toBe(1);
  });
});
