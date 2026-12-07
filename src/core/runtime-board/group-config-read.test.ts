import { beforeEach, afterEach, describe, expect, it } from 'vitest';

import { closeDb } from '../../shared/db/connection.js';
import { createAgentGroup, getAgentGroup, setAgentGroupArchived } from '../../shared/db/agent-groups.js';
import { setAgentGroupConfigFlags } from '../../shared/groups-host/config-flags.js';
import { getAuditEventsForTarget } from '../../shared/db/audit-events.js';
import { getDb } from '../../shared/db/connection.js';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import { buildGroupConfigView, queryGroupConfig, queryGroupConfigs } from './group-config-read.js';
import {
  GroupConfigConflictError,
  getCurrentGroupConfigRevisionId,
} from '../../shared/groups-host/config-revisions.js';
import {
  applyGroupConfigWrite,
  validateGroupConfigInput,
  type NormalizedGroupConfigWrite,
} from '../../shared/runtime-board/group-config-write.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

beforeEach(() => {
  initMigratedTestDb();
  createAgentGroup({
    id: 'g1',
    name: 'Group One',
    folder: 'group_one',
    created_at: '2026-07-01T00:00:00.000Z',
  });
});

afterEach(() => closeDb());

function normalize(raw: unknown): NormalizedGroupConfigWrite {
  const res = validateGroupConfigInput(raw);
  if (!res.ok) throw new Error(`fixture invalid: ${res.error}`);
  return res.value;
}

describe('queryGroupConfig[s] DB-backed read view', () => {
  it('returns defaults for a group with no container_configs row', async () => {
    const view = queryGroupConfig('g1');
    expect(view).not.toBeNull();
    expect(view!.hasConfigRow).toBe(false);
    expect(view!.container.skills).toBe('all');
    expect(view!.container.mcpTools).toBeNull();
    expect(view!.container.cliScope).toBe('group');
    expect(view!.container.additionalMounts).toEqual([]);
    expect(view!.flags).toEqual({ skillUsageRetentionDays: 90, agentlyMailEnabled: false });
  });

  it('null for an unknown group; list contains the created group', async () => {
    expect(queryGroupConfig('ghost')).toBeNull();
    expect(queryGroupConfigs().groups.map((g) => g.agentGroupId)).toEqual(['g1']);
  });

  it('exposes archivedAt on the per-group detail read even when archived (per-group detail reads are never filtered)', () => {
    expect(queryGroupConfig('g1')!.archivedAt).toBeNull();

    setAgentGroupArchived('g1', '2026-08-01T00:00:00.000Z');
    const archivedView = queryGroupConfig('g1')!;
    expect(archivedView.archivedAt).toBe('2026-08-01T00:00:00.000Z');
    expect(queryGroupConfigs().groups.map((g) => g.agentGroupId)).toEqual(['g1']);
    expect(queryGroupConfigs().groups[0].archivedAt).toBe('2026-08-01T00:00:00.000Z');
  });

  it('preserves ${VAR} placeholders verbatim in mcpServers without resolving them', async () => {
    await applyGroupConfigWrite(
      'g1',
      normalize({ mcpServers: { nmem: { command: 'nmem', env: { TOKEN: '${NMEM_TOKEN}' } } } }),
    );
    const view = queryGroupConfig('g1')!;
    expect((view.container.mcpServers.nmem as { env: { TOKEN: string } }).env.TOKEN).toBe('${NMEM_TOKEN}');
  });
});

describe('applyGroupConfigWrite saves to the group configuration revisions', () => {
  it('saves configuration fields as one revision', async () => {
    await applyGroupConfigWrite(
      'g1',
      normalize({ effort: 'high', skills: ['a', 'b'], packagesApt: ['git'], cliScope: 'global' }),
    );
    expect(getGroupConfig('g1')).toMatchObject({
      effort: 'high',
      cliScope: 'global',
      skills: ['a', 'b'],
      packages: { apt: ['git'], npm: [] },
    });
  });

  it('writes agent_groups identity + flags through the guarded setters', async () => {
    await applyGroupConfigWrite(
      'g1',
      normalize({ name: 'Renamed', agentlyMailEnabled: true, skillUsageRetentionDays: 7 }),
    );
    const group = getAgentGroup('g1')!;
    expect(group.name).toBe('Renamed');
    expect(group.agently_mail_enabled).toBe(1);
    expect(group.skill_usage_retention_days).toBe(7);
    expect(queryGroupConfig('g1')!.flags).toEqual({ skillUsageRetentionDays: 7, agentlyMailEnabled: true });
  });

  it('leaves the stored columns of removed switches untouched when an old page sends them', async () => {
    const before = getAgentGroup('g1')!;
    await applyGroupConfigWrite(
      'g1',
      normalize({ curatorEnabled: false, curatorCron: '0 9 * * 1', curatorDropAgeDays: 7, reviewForkEnabled: false }),
      { actorId: 'web:alice' },
    );
    const after = getAgentGroup('g1')!;
    expect(after.curator_enabled).toBe(before.curator_enabled);
    expect(after.curator_cron).toBe(before.curator_cron);
    expect(after.curator_drop_age_days).toBe(before.curator_drop_age_days);
    expect(after.review_fork_enabled).toBe(before.review_fork_enabled);
    expect(
      getAuditEventsForTarget('agent_group', 'g1').filter((e) => e.action === 'agent_group.config_flags.update'),
    ).toEqual([]);
  });

  it('audits every flag change with the actor, the reason and the before and after values', async () => {
    await applyGroupConfigWrite('g1', normalize({ agentlyMailEnabled: true, skillUsageRetentionDays: 30 }), {
      actorId: 'web:alice',
      operationId: 'op-flags-1',
    });
    const [row] = getAuditEventsForTarget('agent_group', 'g1');
    expect(row).toMatchObject({
      actor_kind: 'user',
      actor_id: 'web:alice',
      action: 'agent_group.config_flags.update',
      status: 'succeeded',
      operation_id: 'op-flags-1',
    });
    expect(JSON.parse(row.metadata_json)).toEqual({
      reason: 'runtime board group configuration form',
      before: { agently_mail_enabled: 0, skill_usage_retention_days: 90 },
      after: { agently_mail_enabled: 1, skill_usage_retention_days: 30 },
    });

    setAgentGroupConfigFlags(
      'g1',
      { agently_mail_enabled: 0 },
      { actorKind: 'system', actorId: 'maintenance', reason: 'disable mail' },
    );
    expect(getAuditEventsForTarget('agent_group', 'g1')).toHaveLength(2);
    setAgentGroupConfigFlags(
      'g1',
      { agently_mail_enabled: 0, skill_usage_retention_days: 30 },
      { actorKind: 'system', actorId: 'maintenance', reason: 'no-op' },
    );
    expect(getAuditEventsForTarget('agent_group', 'g1')).toHaveLength(2);
    expect(() =>
      setAgentGroupConfigFlags('g1', { skill_manage_enabled: 0 } as never, {
        actorKind: 'system',
        actorId: 'maintenance',
        reason: 'retired column',
      }),
    ).toThrow(/Invalid agent_groups config flag column/);
    expect(() =>
      setAgentGroupConfigFlags('g1', { curator_enabled: 0 } as never, {
        actorKind: 'system',
        actorId: 'maintenance',
        reason: 'removed curator',
      }),
    ).toThrow(/Invalid agent_groups config flag column/);
    expect(getDb().prepare('SELECT COUNT(*) AS c FROM audit_events').get()).toEqual({ c: 2 });
  });

  it('shows the stored configuration in the read view, and clears the tool selection with null', async () => {
    await applyGroupConfigWrite('g1', normalize({ effort: 'high', skills: ['x'], mcpTools: [] }));
    const view = buildGroupConfigView(getAgentGroup('g1')!, getGroupConfig('g1'));
    expect(view.container).toMatchObject({ effort: 'high', skills: ['x'], mcpTools: [] });
    expect(view.hasConfigRow).toBe(true);

    await applyGroupConfigWrite('g1', normalize({ mcpTools: null }));
    expect(getGroupConfig('g1')!.mcpTools).toBeUndefined();
    expect(queryGroupConfig('g1')!.container.mcpTools).toBeNull();
  });

  it('refuses a provider field: the runtime is set by a route channel', () => {
    for (const key of ['provider', 'agentProvider', 'model', 'authMode']) {
      expect(validateGroupConfigInput({ [key]: 'claude' })).toMatchObject({ ok: false, field: key });
    }
  });
});

describe('a save of host-side fields only still honours the expected revision', () => {
  it('refuses a stale name, CLI scope or flag save and writes nothing', async () => {
    await applyGroupConfigWrite('g1', normalize({ effort: 'high' }), { actorId: 'web:bob' }, null);
    expect(getCurrentGroupConfigRevisionId('g1')).not.toBeNull();

    await expect(
      applyGroupConfigWrite(
        'g1',
        normalize({ name: 'Stale', cliScope: 'global', agentlyMailEnabled: true }),
        { actorId: 'web:alice' },
        null,
      ),
    ).rejects.toBeInstanceOf(GroupConfigConflictError);
    expect(getAgentGroup('g1')!.name).toBe('Group One');
    expect(getAgentGroup('g1')!.agently_mail_enabled).toBe(0);
    expect(getGroupConfig('g1')?.cliScope ?? 'group').toBe('group');
  });

  it('writes host-side fields when the expected revision is current', async () => {
    await applyGroupConfigWrite('g1', normalize({ effort: 'high' }), { actorId: 'web:bob' }, null);
    const current = getCurrentGroupConfigRevisionId('g1');
    const saved = await applyGroupConfigWrite('g1', normalize({ name: 'Fresh' }), { actorId: 'web:alice' }, current);
    expect(getAgentGroup('g1')!.name).toBe('Fresh');
    expect(saved.revisionId).toBeNull();
  });
});
