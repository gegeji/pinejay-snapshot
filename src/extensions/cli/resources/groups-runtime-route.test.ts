import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getGroupConfig } from '../../../shared/groups-host/group-config.js';

import { createAgentGroup } from '../../../shared/db/agent-groups.js';
import { closeDb } from '../../../shared/db/connection.js';
import {
  getCurrentGroupConfig,
  getCurrentGroupConfigRevisionId,
} from '../../../shared/groups-host/config-revisions.js';
import { saveGroupConfig, type SaveGroupConfigInput } from '../../../shared/groups-host/group-config-save.js';
import type { RuntimeRoutesConfig } from '../../../shared/groups-host/runtime-routes.js';
import { dispatch } from '../../../core/cli/dispatch.js';
import { groupsResource } from './groups.js';
import { installCliRegistry } from '../../../core/cli/registry.js';
import { initMigratedTestDb } from '../../../shared/db/__tests__/migrated-test-db.js';

function saveRoutes(input: Omit<SaveGroupConfigInput, 'patch'> & { runtimeRoutes: RuntimeRoutesConfig }) {
  const { runtimeRoutes, ...rest } = input;
  return saveGroupConfig({ ...rest, patch: { runtimeRoutes } });
}

installCliRegistry({ resources: [groupsResource] });

beforeEach(() => {
  initMigratedTestDb();
  createAgentGroup({ id: 'fresh', name: 'Fresh', folder: 'fresh', created_at: '2026-10-14' });
});
afterEach(() => closeDb());

const update = (args: Record<string, unknown>) =>
  dispatch({ id: 'request', command: 'groups-config-update', args: { id: 'fresh', ...args } }, { caller: 'host' });
const complete = { channel: 'claude-oauth', model: 'claude-sonnet-4-6' };

describe('CLI runtime route configuration', () => {
  it('persists speed across partial updates, then switches back to standard', async () => {
    expect(await update({ channel: 'codex-oauth', model: 'gpt-native', 'service-tier': 'fast' })).toMatchObject({
      ok: true,
      data: { runtime_route: { serviceTier: 'fast' } },
    });
    expect(await update({ model: 'gpt-other' })).toMatchObject({
      ok: true,
      data: { runtime_route: { serviceTier: 'fast', model: 'gpt-other' } },
    });
    expect(await update({ 'service-tier': 'default' })).toMatchObject({
      ok: true,
      data: { runtime_route: { serviceTier: 'default' } },
    });
    const revision = getCurrentGroupConfigRevisionId('fresh');
    expect(await update({ 'service-tier': 'bad' })).toMatchObject({ ok: false });
    expect(getCurrentGroupConfigRevisionId('fresh')).toBe(revision);
  });
  it('creates and activates the first explicit OAuth route through normal dispatch', async () => {
    expect(getGroupConfig('fresh')).toBeNull();
    expect(await update(complete)).toMatchObject({
      ok: true,
      data: {
        runtime_routes: {
          defaultRoute: 'primary',
          routes: {
            primary: { channel: 'claude-oauth', model: 'claude-sonnet-4-6' },
          },
        },
      },
    });
    expect(getCurrentGroupConfigRevisionId('fresh')).not.toBeNull();
  });

  it('writes the effort into a new active revision, and refuses an unknown effort', async () => {
    await update(complete);
    const before = getCurrentGroupConfigRevisionId('fresh');
    expect(await update({ effort: 'high' })).toMatchObject({ ok: true });
    const after = getCurrentGroupConfigRevisionId('fresh');
    expect(after).not.toBe(before);
    expect(getCurrentGroupConfig('fresh')!.config.effort).toBe('high');

    expect(await update({ effort: 'extreme' })).toMatchObject({ ok: false });
    expect(getCurrentGroupConfigRevisionId('fresh')).toBe(after);
  });

  it('creates the first API-key route only with an explicit outlet', async () => {
    expect(await update({ ...complete, channel: 'claude-api-key' })).toMatchObject({ ok: false });
    expect(getGroupConfig('fresh')?.runtimeRoutes).toBeUndefined();
    expect(await update({ ...complete, channel: 'claude-api-key', outlet: 'anthropic' })).toMatchObject({
      ok: true,
      data: { runtime_route: { channel: 'claude-api-key', outlet: 'anthropic' } },
    });
  });

  it('refuses an outlet on an OAuth channel and a channel outside the four', async () => {
    expect(await update({ ...complete, outlet: 'anthropic' })).toMatchObject({ ok: false });
    expect(await update({ ...complete, channel: 'gemini-oauth' })).toMatchObject({ ok: false });
    expect(getGroupConfig('fresh')?.runtimeRoutes).toBeUndefined();
  });

  it.each(['channel', 'model'])('rejects missing first-route %s without activating a revision', async (field) => {
    const args: Record<string, unknown> = { ...complete };
    delete args[field];
    expect(await update(args)).toMatchObject({ ok: false });
    expect(getGroupConfig('fresh')?.runtimeRoutes).toBeUndefined();
    expect(getCurrentGroupConfigRevisionId('fresh')).toBeNull();
  });

  it('preserves existing route fields and additional routes during partial updates', async () => {
    await saveRoutes({
      agentGroupId: 'fresh',
      runtimeRoutes: {
        defaultRoute: 'main',
        routes: {
          main: { channel: 'claude-oauth', model: 'claude-sonnet-4-6' },
          alternate: { channel: 'codex-oauth', model: 'gpt-native' },
        },
      },
      actor: 'test',
      source: 'test',
      reason: 'test',
      operationId: 'seed',
      expectedRevisionId: null,
    });
    expect(await update({ model: 'claude-native' })).toMatchObject({
      ok: true,
      data: {
        runtime_routes: {
          defaultRoute: 'main',
          routes: {
            main: { channel: 'claude-oauth', model: 'claude-native' },
            alternate: { channel: 'codex-oauth', model: 'gpt-native' },
          },
        },
      },
    });
  });

  it('keeps agent approval and group scope gates in front of first-route writes', async () => {
    const context = { caller: 'agent' as const, agentGroupId: 'fresh', sessionId: 'missing', messagingGroupId: 'chat' };
    expect(
      await dispatch({ id: 'request', command: 'groups-config-update', args: { id: 'other', ...complete } }, context),
    ).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await dispatch({ id: 'request', command: 'groups-config-update', args: complete }, context)).toMatchObject({
      ok: false,
      error: { message: 'Session not found.' },
    });
    expect(getGroupConfig('fresh')?.runtimeRoutes).toBeUndefined();
  });
});
