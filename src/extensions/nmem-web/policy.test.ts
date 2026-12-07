import { productFailure } from '../../shared/i18n/product-errors.js';
import { seedGroupConfig } from '../../shared/groups-host/group-config-test-support.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb } from '../../shared/db/connection.js';
import { getAuditEvents } from '../../shared/db/audit-events.js';
import { createAgentGroup } from '../../shared/db/agent-groups.js';
import { getNmemScopeSetting, upsertNmemScopeSetting } from '../nmem/nmem-policy.js';
import { parseContainerConfig } from '../../core/container/container-config.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { getActiveSessions } from '../../shared/db/sessions.js';
import { CHRONICLE_SERVICE_GROUP_IDS } from '../chronicle/db/access-policy.js';
import { createNmemContainerConfig } from '../nmem/container-config.js';
import { NMEM_MCP_SERVER_NAME } from '../nmem/nmem-mcp.js';
import { NmemPolicyWriteRouter, queryNmemPolicyView } from './policy.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

beforeEach(() => {
  initMigratedTestDb();
});
afterEach(() => closeDb());

describe('NmemPolicyWriteRouter', () => {
  it('requires server-authored confirmation for capability broadening and writes audited policy', async () => {
    const router = new NmemPolicyWriteRouter();
    const request = {
      method: 'POST',
      pathname: '/api/nmem/policy/scopes/update',
      body: {
        opId: 'op-1',
        scopeType: 'default',
        scopeId: '',
        capabilityMode: 'admin',
        exportMode: 'disabled',
        workingMemoryMode: 'enabled',
      },
      actorId: 'operator-1',
    };
    const proposed = await router.handle(request);
    expect(proposed).toMatchObject({
      status: 409,
      body: {
        requiresConfirm: true,
        opId: 'op-1',
        confirmation: { action: 'update', scope: { type: 'default', id: '', name: null } },
      },
    });
    expect(proposed?.body).not.toHaveProperty('summary');
    expect(getNmemScopeSetting('default', '')).toBeUndefined();

    const applied = await router.handle({ ...request, body: { ...request.body, confirm: true } });
    expect(applied).toMatchObject({ status: 200, body: { ok: true, opId: 'op-1' } });
    expect(getNmemScopeSetting('default', '')).toMatchObject({
      capability_mode: 'admin',
      export_mode: 'disabled',
      working_memory_mode: 'enabled',
    });
    expect(getAuditEvents({ operationId: 'op-1', limit: 10 }).map((event) => event.status)).toEqual(
      expect.arrayContaining(['requested', 'succeeded']),
    );
  });

  it('requires confirmation before unsetting a pinned capability, since the scope falls back to the built-in', async () => {
    upsertNmemScopeSetting({ scopeType: 'logical_channel', scopeId: 'talk_review', capabilityMode: 'observe' });
    const router = new NmemPolicyWriteRouter();
    const request = {
      method: 'POST',
      pathname: '/api/nmem/policy/scopes/unset',
      body: { opId: 'op-unset', scopeType: 'logical_channel', scopeId: 'talk_review' },
      actorId: 'operator-1',
    };

    const proposed = await router.handle(request);
    expect(proposed).toMatchObject({
      status: 409,
      body: {
        requiresConfirm: true,
        opId: 'op-unset',
        confirmation: { action: 'unset', scope: { type: 'logical_channel', id: 'talk_review', name: null } },
      },
    });
    expect(JSON.stringify(proposed?.body)).not.toContain('logical_channel:');
    expect(getNmemScopeSetting('logical_channel', 'talk_review')).toMatchObject({ capability_mode: 'observe' });

    const applied = await router.handle({ ...request, body: { ...request.body, confirm: true } });
    expect(applied).toMatchObject({ status: 200, body: { ok: true } });
    expect(getNmemScopeSetting('logical_channel', 'talk_review')).toBeUndefined();
  });

  it('unsets a scope that pinned nothing without a handshake', async () => {
    const result = await new NmemPolicyWriteRouter().handle({
      method: 'POST',
      pathname: '/api/nmem/policy/scopes/unset',
      body: { scopeType: 'logical_channel', scopeId: 'never-pinned' },
      actorId: 'operator-1',
    });
    expect(result).toMatchObject({ status: 200 });
  });

  it('requires confirmation for switching an explicit pin to inherit', async () => {
    upsertNmemScopeSetting({ scopeType: 'default', scopeId: '', capabilityMode: 'observe' });
    const result = await new NmemPolicyWriteRouter().handle({
      method: 'POST',
      pathname: '/api/nmem/policy/scopes/update',
      body: { scopeType: 'default', scopeId: '', capabilityMode: 'inherit' },
      actorId: 'operator-1',
    });
    expect(result).toMatchObject({ status: 409, body: { requiresConfirm: true } });
    expect(getNmemScopeSetting('default', '')).toMatchObject({ capability_mode: 'observe' });
  });

  it('reads each name table once per policy view, not once per active session', () => {
    createAgentGroup({
      id: 'g1',
      name: 'One',
      folder: 'one',
      created_at: '2026-07-01T00:00:00.000Z',
    });
    seedGroupConfig('g1', {
      runtimeRoutes: {
        defaultRoute: 'primary',
        routes: { primary: { channel: 'codex-oauth', model: 'gpt-test' } },
      },
    });
    const db = getDb();
    for (const id of ['s1', 's2', 's3']) {
      db.prepare('INSERT INTO sessions (id, agent_group_id, thread_id, status, created_at) VALUES (?, ?, ?, ?, ?)').run(
        id,
        'g1',
        `thread-${id}`,
        'active',
        '2026-07-01T00:00:00.000Z',
      );
    }
    const prepared: string[] = [];
    const realPrepare = db.prepare.bind(db);
    (db as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
      prepared.push(sql);
      return realPrepare(sql);
    };
    try {
      const view = queryNmemPolicyView();
      expect(view.bindings).toHaveLength(3);
      expect(view.bindings.every((binding) => binding.agentName === 'One')).toBe(true);
      for (const table of ['FROM agent_groups', 'FROM logical_channels', 'FROM messaging_groups']) {
        expect(prepared.filter((sql) => sql.includes(table) && sql.startsWith('SELECT *')).length).toBe(1);
      }
    } finally {
      (db as unknown as { prepare: unknown }).prepare = realPrepare;
    }
  });

  it('rejects invalid modes without mutating or recording a false success', async () => {
    const result = await new NmemPolicyWriteRouter().handle({
      method: 'POST',
      pathname: '/api/nmem/policy/scopes/update',
      body: { scopeType: 'default', scopeId: '', capabilityMode: 'god' },
      actorId: 'operator-1',
    });
    expect(result).toMatchObject({ status: 400 });
    expect(getNmemScopeSetting('default', '')).toBeUndefined();
  });
});

describe('policy presentation failures preserve writes and audit', () => {
  it.each([
    [{ scopeType: 'bad' }, 'nmem_policy_scope_type'],
    [{ scopeType: 'logical_channel' }, 'nmem_policy_scope_required'],
    [{ scopeType: 'default', capabilityMode: null }, 'nmem_policy_capability'],
    [{ scopeType: 'default', exportMode: '' }, 'nmem_policy_export'],
    [{ scopeType: 'default', workingMemoryMode: 'bad' }, 'nmem_policy_working_memory'],
    [{ scopeType: 'default' }, 'nmem_policy_no_fields'],
  ] as const)('keeps invalid policy request %j non-mutating with stable failure %s', async (body, code) => {
    const result = await new NmemPolicyWriteRouter().handle({
      method: 'POST',
      pathname: '/api/nmem/policy/scopes/update',
      body,
      actorId: 'synthetic-operator',
    });
    const failure = productFailure(code, {});
    expect(result).toMatchObject({ status: 400, body: { errorCode: code, errorMessage: failure.message } });
    expect(getNmemScopeSetting('default', '')).toBeUndefined();
    expect(getAuditEvents({ limit: 10 }).some((e) => e.status === 'succeeded')).toBe(false);
  });
  it('reports missing policy storage with a typed cause and retains failed audit evidence', async () => {
    getDb().exec('DROP TABLE nmem_scope_settings');
    const result = await new NmemPolicyWriteRouter().handle({
      method: 'POST',
      pathname: '/api/nmem/policy/scopes/update',
      body: { scopeType: 'default', opId: 'missing-storage', capabilityMode: 'observe', confirm: true },
      actorId: 'synthetic-operator',
    });
    expect(result).toMatchObject({ status: 400, body: { opId: 'missing-storage', errorCode: 'nmem_policy_storage' } });
    expect(getAuditEvents({ operationId: 'missing-storage', limit: 10 }).map((e) => e.status)).toEqual(
      expect.arrayContaining(['requested', 'failed']),
    );
  });
});

describe('queryNmemPolicyView tool enforcement', () => {
  it.each(['claude', 'codex'])('reports a hard allowlist and no delete tool for a %s session', (runtime) => {
    createAgentGroup({
      id: 'g1',
      name: 'One',
      folder: 'one',
      created_at: '2026-07-01T00:00:00.000Z',
    });
    seedGroupConfig('g1', {
      runtimeRoutes: {
        defaultRoute: 'primary',
        routes: { primary: { channel: `${runtime as 'codex' | 'claude'}-oauth` as const, model: 'model-test' } },
      },
    });
    getDb()
      .prepare('INSERT INTO sessions (id, agent_group_id, thread_id, status, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('s1', 'g1', 'thread-s1', 'active', '2026-07-01T00:00:00.000Z');

    const tools = queryNmemPolicyView().bindings[0]!.tools;
    expect(tools.enforcement).toBe('hard_allowlist');
    expect(tools.mcp).not.toContain('memory_delete');
  });
});

describe('queryNmemPolicyView on Chronicle sessions', () => {
  it.each([
    ['claude', null],
    ['codex', null],
    ['claude', 'observe'],
    ['codex', 'observe'],
  ] as const)('lists the tools a %s spawn injects (capability pin: %s)', (runtime, pinned) => {
    if (pinned) upsertNmemScopeSetting({ scopeType: 'default', scopeId: '', capabilityMode: pinned });
    const db = getDb();
    for (const groupId of CHRONICLE_SERVICE_GROUP_IDS) {
      createAgentGroup({
        id: groupId,
        name: groupId,
        folder: groupId,
        created_at: '2026-07-01T00:00:00.000Z',
      });
      seedGroupConfig(groupId, {
        runtimeRoutes: {
          defaultRoute: 'primary',
          routes: { primary: { channel: `${runtime as 'codex' | 'claude'}-oauth` as const, model: 'model-test' } },
        },
      });
      db.prepare('INSERT INTO sessions (id, agent_group_id, thread_id, status, created_at) VALUES (?, ?, ?, ?, ?)').run(
        `s-${groupId}`,
        groupId,
        `thread-${groupId}`,
        'active',
        '2026-07-01T00:00:00.000Z',
      );
    }
    const contribution = createNmemContainerConfig(hostExtensionSettings);
    const sessions = new Map(getActiveSessions().map((session) => [session.id, session]));
    const bindings = queryNmemPolicyView().bindings;
    expect(bindings.map((binding) => binding.agentGroupId).sort()).toEqual([...CHRONICLE_SERVICE_GROUP_IDS].sort());

    for (const binding of bindings) {
      expect(binding.effective.chronicleSurface).toBe(true);
      const config = parseContainerConfig({});
      contribution.mcpServers!({
        session: sessions.get(binding.sessionId)!,
        provider: binding.provider,
        sharedDataAllowed: true,
        config,
      });
      const env = contribution.env!({
        agentGroupId: binding.agentGroupId,
        config,
        sharedDataAllowed: true,
        hostAddress: 'gateway.test',
      });

      expect(binding.provider).toBe(runtime);
      expect(binding.tools.mcpAttached).toBe(true);
      expect(config.mcpServers[NMEM_MCP_SERVER_NAME]).toBeDefined();
      expect(binding.tools.mcp).toEqual(config.mcpServerToolAllow?.[NMEM_MCP_SERVER_NAME]);
      expect(binding.tools.mcp.includes('memory_add')).toBe(pinned !== 'observe');
      expect(binding.tools.enforcement).toBe('hard_allowlist');
      expect(env.some((entry) => entry.name === 'NANOCLAW_NMEM_CAPABILITY')).toBe(true);
      expect(binding.tools.builtIn).toEqual(['nmem_feed_query', 'nmem_evolves_query']);
    }
  });
});
