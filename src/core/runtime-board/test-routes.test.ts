import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';

import { closeDb } from '../../shared/db/connection.js';
import { getRuntimeEvents } from '../../shared/db/runtime-events.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { registerTestRoutes, isTestRoutesEnabled } from './test-routes.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

describe('test-only runtime-board routes', () => {
  beforeEach(() => {
    initMigratedTestDb();
  });

  afterEach(() => {
    closeDb();
    vi.unstubAllEnvs();
  });

  it('isTestRoutesEnabled returns true under NODE_ENV=test', () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('NANOCLAW_TEST_ROUTES', '');
    expect(isTestRoutesEnabled()).toBe(true);
  });

  it('isTestRoutesEnabled returns true with NANOCLAW_TEST_ROUTES=1', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NANOCLAW_TEST_ROUTES', '1');
    expect(isTestRoutesEnabled()).toBe(true);
  });

  it('isTestRoutesEnabled returns false in prod without override', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NANOCLAW_TEST_ROUTES', '');
    expect(isTestRoutesEnabled()).toBe(false);
  });

  it('injectEvent throws on bad kind (fixture typo guard)', () => {
    const handlers = registerTestRoutes();
    expect(() =>
      handlers.injectEvent({
        severity: 'warn',
        summary: 'bad kind test',
        sessionId: 'sess_test',
        detail: { kind: 'definitely.not.a.real.kind' } as any,
      } as any),
    ).toThrow(/unknown runtime event kind/);
  });

  it('injectEvent throws on bad severity (fixture typo guard)', () => {
    const handlers = registerTestRoutes();
    expect(() =>
      handlers.injectEvent({
        severity: 'wat' as any,
        summary: 'bad severity test',
        sessionId: 'sess_test',
        detail: {
          kind: 'observability.event-write-failed',
          originalKind: 'container.spawned',
          error: 'test',
        },
      }),
    ).toThrow(/invalid severity/);
  });

  it('injectEvent writes a runtime_events row via recordRuntimeEvent', async () => {
    const handlers = registerTestRoutes();
    const res = await handlers.injectEvent({
      severity: 'error',
      summary: 'channel not engaged',
      sessionId: 'sess_test',
      agentGroupId: 'g1',
      detail: {
        kind: 'delivery.permanent-cancelled',
        messageId: 'm1',
        reason: 'channel-not-engaged',
        errorClass: 'ChannelNotEngagedError',
        throwSite: 'delivery.ts:87',
        attempts: 1,
      },
    });
    expect(res.id).toMatch(/^evt-/);
    const rows = getRuntimeEvents({ sessionId: 'sess_test', limit: 10 });
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('delivery.permanent-cancelled');
  });

  it('clearEvents deletes all rows', async () => {
    const handlers = registerTestRoutes();
    await handlers.injectEvent({
      severity: 'warn',
      summary: 'write failed',
      detail: {
        kind: 'observability.event-write-failed',
        originalKind: 'container.spawned',
        error: 'test error',
      },
    });
    await handlers.injectEvent({
      severity: 'warn',
      summary: 'write failed again',
      detail: {
        kind: 'observability.event-write-failed',
        originalKind: 'container.exited',
        error: 'test error 2',
      },
    });
    expect(getRuntimeEvents({ limit: 10 })).toHaveLength(2);
    const res = await handlers.clearEvents();
    expect(res.deleted).toBe(2);
    expect(getRuntimeEvents({ limit: 10 })).toHaveLength(0);
  });

  it('seedGroup creates the group with one complete primary route', () => {
    const handlers = registerTestRoutes();
    expect(handlers.seedGroup({ id: 'e2e_cfg_a', name: 'Config A', folder: 'e2e_cfg_a', effort: 'high' })).toEqual({
      agentGroupId: 'e2e_cfg_a',
    });
    expect(getAgentGroup('e2e_cfg_a')?.name).toBe('Config A');
    const config = getGroupConfig('e2e_cfg_a');
    expect(config?.runtimeRoutes).toEqual({
      defaultRoute: 'primary',
      routes: { primary: { channel: 'codex-oauth', model: 'gpt-5.6-terra' } },
    });
    expect(config?.effort).toBe('high');
  });

  it('seedLongSession refuses malformed ids and sizes', () => {
    const handlers = registerTestRoutes();
    expect(() => handlers.seedLongSession({ sessionId: '../x', agentGroupId: 'g', turns: 1 })).toThrow(/invalid/);
    expect(() => handlers.seedLongSession({ sessionId: 's', agentGroupId: 'g', turns: 0 })).toThrow(/turns/);
  });

  it('seedGroup refuses a reused or malformed id', () => {
    const handlers = registerTestRoutes();
    handlers.seedGroup({ id: 'e2e_cfg_b', name: 'Config B', folder: 'e2e_cfg_b' });
    expect(() => handlers.seedGroup({ id: 'e2e_cfg_b', name: 'Again', folder: 'e2e_cfg_b2' })).toThrow(
      /already seeded/,
    );
    expect(() => handlers.seedGroup({ id: '../x', name: 'Bad', folder: 'bad' })).toThrow(/invalid/);
  });
});
