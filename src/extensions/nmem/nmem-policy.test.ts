import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb } from '../../shared/db/index.js';
import { createAgentGroup } from '../../shared/db/agent-groups.js';
import { createMessagingGroup } from '../../shared/db/messaging-groups.js';
import { resolveNmemPolicy, resolveNmemPolicyDetails, upsertNmemScopeSetting } from './nmem-policy.js';
import type { Session } from '../../shared/types.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

function now(): string {
  return new Date().toISOString();
}

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-1',
    agent_group_id: 'qa_agent',
    messaging_group_id: 'mg-1',
    thread_id: null,
    logical_channel_id: 'qa',
    status: 'active',
    container_status: 'idle',
    last_active: null,
    created_at: now(),
    ...overrides,
  };
}

beforeEach(() => {
  initMigratedTestDb();
  createAgentGroup({
    id: 'qa_agent',
    name: 'QA',
    folder: 'qa',
    created_at: now(),
  });
  createMessagingGroup({
    id: 'mg-1',
    channel_type: 'telegram',
    platform_id: 'tg-1',
    name: 'QA Chat',
    is_group: 1,
    unknown_sender_policy: 'strict',
    created_at: now(),
  });
});

afterEach(() => closeDb());

describe('resolveNmemPolicy', () => {
  it('enables export and Working Memory by default for normal channel sessions', () => {
    expect(resolveNmemPolicy(session())).toMatchObject({
      exportEnabled: true,
      workingMemoryEnabled: true,
      space: null,
      chronicleSurface: false,
    });
  });

  it('enables container write by default unless a scope opts out', () => {
    expect(resolveNmemPolicy(session())).toMatchObject({ capability: 'contribute', writeEnabled: true });
  });

  it('defaults talk_review to curate and lets an explicit capability narrow it', () => {
    const review = session({ logical_channel_id: 'talk_review' });
    expect(resolveNmemPolicy(review)).toMatchObject({ capability: 'curate', writeEnabled: true });
    upsertNmemScopeSetting({
      scopeType: 'logical_channel',
      scopeId: 'talk_review',
      capabilityMode: 'observe',
    });
    expect(resolveNmemPolicy(review)).toMatchObject({ capability: 'observe', writeEnabled: false });
  });

  it('prefers explicit capability_mode over the legacy write_mode fallback', () => {
    upsertNmemScopeSetting({
      scopeType: 'logical_channel',
      scopeId: 'qa',
      writeMode: 'disabled',
      capabilityMode: 'admin',
    });
    expect(resolveNmemPolicy(session())).toMatchObject({ capability: 'admin', writeEnabled: true });
  });

  it('lets a messaging-group scope disable container write while export/WM stay on', () => {
    upsertNmemScopeSetting({
      scopeType: 'messaging_group',
      scopeId: 'mg-1',
      writeMode: 'disabled',
    });
    expect(resolveNmemPolicy(session())).toMatchObject({
      exportEnabled: true,
      workingMemoryEnabled: true,
      writeEnabled: false,
      capability: 'observe',
    });
  });

  it('resolves write_mode default→logical_channel→messaging_group with the nearest scope winning', () => {
    upsertNmemScopeSetting({ scopeType: 'default', scopeId: '', writeMode: 'disabled' });
    upsertNmemScopeSetting({ scopeType: 'logical_channel', scopeId: 'qa', writeMode: 'enabled' });
    expect(resolveNmemPolicy(session()).writeEnabled).toBe(true);
  });

  it('returns the exact inheritance source for each effective field', () => {
    upsertNmemScopeSetting({ scopeType: 'default', scopeId: '', exportMode: 'disabled', capabilityMode: 'observe' });
    upsertNmemScopeSetting({
      scopeType: 'logical_channel',
      scopeId: 'qa',
      capabilityMode: 'curate',
      space: 'qa-space',
    });
    const resolution = resolveNmemPolicyDetails(session());
    expect(resolution.policy).toMatchObject({ exportEnabled: false, capability: 'curate', space: 'qa-space' });
    expect(resolution.sources).toMatchObject({
      export: 'default:',
      capability: 'logical_channel:qa',
      space: 'logical_channel:qa',
    });
  });

  it('lets the default scope disable container write everywhere', () => {
    upsertNmemScopeSetting({ scopeType: 'default', scopeId: '', writeMode: 'disabled' });
    expect(resolveNmemPolicy(session()).writeEnabled).toBe(false);
  });

  it('exports the TG chronicle channel by default but keeps Working Memory off', () => {
    expect(
      resolveNmemPolicy(session({ logical_channel_id: 'chronicle', agent_group_id: 'chronicle_agent' })),
    ).toMatchObject({
      exportEnabled: true,
      workingMemoryEnabled: false,
      chronicleSurface: true,
    });
  });

  it('lets an operator disable TG chronicle export via a scope setting', () => {
    upsertNmemScopeSetting({
      scopeType: 'logical_channel',
      scopeId: 'chronicle',
      exportMode: 'disabled',
    });
    expect(
      resolveNmemPolicy(session({ logical_channel_id: 'chronicle', agent_group_id: 'chronicle_agent' })).exportEnabled,
    ).toBe(false);
  });

  it('keeps the web panel chat surface export-blocked by default', () => {
    expect(resolveNmemPolicy(session({ agent_group_id: 'chronicle_web_agent' }))).toMatchObject({
      exportEnabled: false,
      workingMemoryEnabled: false,
      chronicleSurface: true,
    });
  });

  it('does not let the default scope re-enable the web panel chat surface', () => {
    upsertNmemScopeSetting({
      scopeType: 'default',
      scopeId: '',
      exportMode: 'enabled',
      workingMemoryMode: 'enabled',
    });

    expect(resolveNmemPolicy(session({ agent_group_id: 'chronicle_web_agent' }))).toMatchObject({
      exportEnabled: false,
      workingMemoryEnabled: false,
      chronicleSurface: true,
    });
  });

  it('lets logical channel settings override messaging-group and default settings', () => {
    upsertNmemScopeSetting({
      scopeType: 'default',
      scopeId: '',
      exportMode: 'disabled',
      workingMemoryMode: 'disabled',
      space: 'default-space',
    });
    upsertNmemScopeSetting({
      scopeType: 'messaging_group',
      scopeId: 'mg-1',
      exportMode: 'enabled',
      workingMemoryMode: 'enabled',
      space: 'mg-space',
    });
    upsertNmemScopeSetting({
      scopeType: 'logical_channel',
      scopeId: 'qa',
      exportMode: 'disabled',
      workingMemoryMode: 'inherit',
      space: 'logical-space',
    });

    expect(resolveNmemPolicy(session())).toMatchObject({
      exportEnabled: false,
      workingMemoryEnabled: true,
      space: 'logical-space',
    });
  });

  it("attributes a Chronicle session's capability/space to the real scope that set them, not a nonexistent Chronicle rule", () => {
    upsertNmemScopeSetting({
      scopeType: 'logical_channel',
      scopeId: 'chronicle',
      capabilityMode: 'admin',
      space: 'team-archive',
    });
    const resolution = resolveNmemPolicyDetails(
      session({ logical_channel_id: 'chronicle', agent_group_id: 'chronicle_agent' }),
    );
    expect(resolution.policy).toMatchObject({ capability: 'admin', space: 'team-archive', chronicleSurface: true });
    expect(resolution.sources.capability).toBe('logical_channel:chronicle');
    expect(resolution.sources.space).toBe('logical_channel:chronicle');
    expect(resolution.sources.workingMemory).toBe('system:chronicle');
  });

  it('falls back to the built_in source label for capability/space on a Chronicle session with no scope row', () => {
    const resolution = resolveNmemPolicyDetails(
      session({ logical_channel_id: 'chronicle', agent_group_id: 'chronicle_agent' }),
    );
    expect(resolution.sources.capability).toBe('built_in');
    expect(resolution.sources.space).toBe('built_in');
  });

  it('recognizes the compiler for the independent prelude policy', () => {
    const backendSession = session({
      agent_group_id: 'chronicle_compiler',
      messaging_group_id: null,
      thread_id: null,
      logical_channel_id: null,
    });
    expect(resolveNmemPolicy(backendSession).chronicleSurface).toBe(true);
  });

  it.each(['chronicle_compiler', 'chronicle_check_assistant'])(
    'keeps Working Memory off for the %s background work even when a scope enables it',
    (agentGroupId) => {
      upsertNmemScopeSetting({ scopeType: 'default', scopeId: '', workingMemoryMode: 'enabled' });
      const backendSession = session({
        agent_group_id: agentGroupId,
        messaging_group_id: null,
        thread_id: null,
        logical_channel_id: null,
      });
      const resolution = resolveNmemPolicyDetails(backendSession);
      expect(resolution.policy.chronicleSurface).toBe(true);
      expect(resolution.policy.workingMemoryEnabled).toBe(false);
      expect(resolution.sources.workingMemory).toBe('system:chronicle');
    },
  );

  it('leaves Working Memory to scope settings for a non-Chronicle backend session', () => {
    upsertNmemScopeSetting({ scopeType: 'default', scopeId: '', workingMemoryMode: 'enabled' });
    const backendSession = session({ messaging_group_id: null, thread_id: null, logical_channel_id: null });
    const resolution = resolveNmemPolicyDetails(backendSession);
    expect(resolution.policy.chronicleSurface).toBe(false);
    expect(resolution.policy.workingMemoryEnabled).toBe(true);
    expect(resolution.sources.workingMemory).toBe('default:');
  });
});

describe('tool-less groups', () => {
  it('neither read the owner working memory nor export or write to it', async () => {
    const { saveGroupConfig } = await import('../../shared/groups-host/group-config-save.js');
    const { getCurrentGroupConfigRevisionId } = await import('../../shared/groups-host/config-revisions.js');
    saveGroupConfig({
      agentGroupId: 'qa_agent',
      patch: { toolAccess: 'none' },
      actor: 'test',
      source: 'test',
      reason: 'test',
      operationId: 'sealed-1',
      expectedRevisionId: getCurrentGroupConfigRevisionId('qa_agent'),
    });
    expect(resolveNmemPolicyDetails(session())).toMatchObject({
      policy: { workingMemoryEnabled: false, exportEnabled: false, writeEnabled: false },
      sources: { workingMemory: 'system:tool-access', export: 'system:tool-access' },
    });
  });
});
